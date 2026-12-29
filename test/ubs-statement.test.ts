import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseUbsStatement } from '../src/connectors/ubs-pdf-parser.ts';
import { SqliteVaultRepository } from '../src/db/sqlite-repository.ts';
import { classifyAndExtractDocument } from '../src/dms/classifier.ts';
import { cardCharges } from '../src/running-costs/card-statement.ts';
import { spendingCategory } from '../src/spending/categories.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const IBAN = 'CH790023012312345678M';

/** A table row as pdftotext prints it. The columns are not in the same place on every page. */
function row(shift: number, cells: { date?: string; text: string; debit?: string; credit?: string; value?: string; balance?: string }): string {
    let line = `${(cells.date ?? '').padEnd(12)}${cells.text}`;
    const put = (text: string | undefined, end: number) => {
        if (text) line = line.padEnd(end + shift - text.length) + text;
    };
    put(cells.debit, 70);
    put(cells.credit, 86);
    put(cells.value, 102);
    put(cells.balance, 120);
    return line;
}
const heading = (shift: number) => row(shift, { date: 'Date', text: 'Information', debit: 'Debits', credit: 'Credits', value: 'Value date', balance: 'Balance' });

const STATEMENT = [
    'UBS Switzerland AG                                                Max Muster',
    'Musterstrasse 1                                                   Beispielweg 2',
    '8000 Zürich                                                       8000 Zürich',
    '',
    'UBS Personal Account CHF',
    'IBAN CH79 0023 0123 1234 5678 M',
    'Account Statement',
    '01.11.2026 - 30.11.2026 / Created: 02.12.2026',
    '',
    'Your account at a glance                 Debits      Credits      Balance',
    'Opening balance                                                  1 200.00',
    'Total credits                                        3 050.00',
    'Total debits                           1 162.95',
    'Closing balance                                                  3 087.05',
    '',
    heading(0),
    row(0, { date: '01.11.26', text: 'Opening balance', balance: '1 200.00' }),
    row(0, { date: '02.11.26', text: 'DEBIT CARD PAYMENT', debit: '12.95', value: '01.11.26', balance: '1 187.05' }),
    row(0, { text: '1234XXXXXXXX5678 12/28' }),
    row(0, { text: 'Coop Muster**1234*' }),
    row(0, { text: '8000 Zürich' }),
    row(0, { text: '01.11.2026, 17:12' }),
    row(0, { text: 'AMOUNT CHF 12.95' }),
    row(0, { date: '05.11.26', text: 'CREDIT UBS TWINT', credit: '50.00', value: '05.11.26', balance: '1 237.05' }),
    row(0, { text: 'MUSTER, ERIKA,' }),
    row(0, { text: '+41790000000' }),
    row(0, { text: 'TWINT-ACC.:+41790000001' }),
    '',
    '                              UBS Switzerland AG, Postfach, 8098 Zürich                 Page 1 / 2',
    '\fUBS Personal Account CHF',
    'IBAN CH79 0023 0123 1234 5678 M',
    '01.11.2026 - 30.11.2026 / Created: 02.12.2026',
    heading(6),
    row(6, { date: '10.11.26', text: 'UBS BANCOMAT WITHDRAWAL', debit: '100.00', value: '10.11.26', balance: '1 137.05' }),
    row(6, { text: '1234XXXXXXXX5678 12/28' }),
    row(6, { date: '25.11.26', text: 'SALARY PAYMENT', credit: '3 000.00', value: '25.11.26', balance: '4 137.05' }),
    row(6, { text: 'Beispiel AG' }),
    row(6, { date: '28.11.26', text: 'PAYMENT TO CARD', debit: '1 050.00', value: '28.11.26', balance: '3 087.05' }),
    row(6, { text: 'XXXX XXXX XXXX 9876' }),
    row(6, { text: 'Turnover total', debit: '1 162.95', credit: '3 050.00' }),
    row(6, { date: '30.11.26', text: 'Closing balance', balance: '3 087.05' }),
    '',
    'All your accounts',
    'UBS Savings Account            CH11 0023 0123 1234 5679 A        12 000.00',
].join('\n');

const parse = (text: string) => parseUbsStatement(text, 'x.pdf', 'a'.repeat(64));

test('reads the account and every payment of a UBS statement', () => {
    const statement = parse(STATEMENT);
    assert.ok(statement);
    assert.deepEqual([statement.bankId, statement.accountIban, statement.currency], ['ubs', IBAN, 'CHF']);
    assert.deepEqual([statement.openingBalance?.signedMinor, statement.openingBalance?.date], [120000n, '2026-11-01']);
    assert.deepEqual([statement.closingBalance?.signedMinor, statement.closingBalance?.date], [308705n, '2026-11-30']);
    assert.deepEqual(
        statement.transactions.map((t) => [t.bookingDate, t.valueDate, t.creditDebit, t.amountMinor, t.counterpartyName]),
        [
            ['2026-11-02', '2026-11-01', 'DBIT', 1295n, 'Coop Muster'],
            ['2026-11-05', '2026-11-05', 'CRDT', 5000n, 'MUSTER, ERIKA'],
            ['2026-11-10', '2026-11-10', 'DBIT', 10000n, 'UBS BANCOMAT WITHDRAWAL'],
            ['2026-11-25', '2026-11-25', 'CRDT', 300000n, 'Beispiel AG'],
            ['2026-11-28', '2026-11-28', 'DBIT', 105000n, 'PAYMENT TO CARD'],
        ],
    );
    assert.equal(new Set(statement.transactions.map((t) => t.acctSvcrRef)).size, 5);
    assert.deepEqual(parse(STATEMENT)?.transactions.map((t) => t.acctSvcrRef), statement.transactions.map((t) => t.acctSvcrRef));
    assert.equal(spendingCategory('PAYMENT TO CARD', null), 'CARD');
});

test('an entry without a balance of its own is read by its column', () => {
    const statement = parse(STATEMENT.replace('01.11.26          1 187.05', '01.11.26'));
    assert.deepEqual(statement?.transactions.slice(0, 2).map((t) => [t.creditDebit, t.amountMinor]), [['DBIT', 1295n], ['CRDT', 5000n]]);
});

test('reads the German statement too', () => {
    const words: Array<[string, string]> = [['Account Statement', 'Kontoauszug'], ['Opening balance', 'Anfangssaldo'], ['Closing balance', 'Schlusssaldo'], ['Turnover total', 'Umsatztotal']];
    const german = words.reduce((text, [from, to]) => text.replaceAll(from, to.padEnd(from.length)), STATEMENT)
        .replaceAll('Date        Information', 'Datum       Informationen').replaceAll('    Debits', 'Belastungen').replaceAll('    Credits', 'Gutschriften').replaceAll('Value date', '    Valuta');
    assert.equal(parse(german)?.transactions.length, 5);
});

test('nothing is imported when the statement does not add up', () => {
    const broken: Array<[string, string]> = [
        ['a wrong amount', STATEMENT.replace('         12.95        ', '         12.96        ')],
        ['a missing entry', STATEMENT.split('\n').filter((l) => !l.includes('SALARY')).join('\n')],
        ['a line that cannot be read', STATEMENT.replace('3 000.00', '3 0o0.00')],
        ['no end', STATEMENT.split('\n').filter((l) => !/^30\.11\.26/.test(l)).join('\n')],
        ['two accounts', `${STATEMENT}\n${STATEMENT}`],
        ['another bank', STATEMENT.replaceAll('CH79 0023 0123 1234 5678 M', 'CH93 0076 2011 6238 5295 7')],
        ['a letter from UBS', 'UBS Switzerland AG\nIBAN CH79 0023 0123 1234 5678 M\nYour Account Statement is ready.'],
    ];
    for (const [name, text] of broken) assert.equal(parse(text), null, name);
});

test('the details of the document are those of the statement', () => {
    const { docType, correspondent, date, amountMinor, iban, guessed } = classifyAndExtractDocument({ filename: 'scan.pdf', text: STATEMENT, rawBytes: Buffer.alloc(0) });
    assert.deepEqual([docType, correspondent, date, amountMinor, iban, guessed], ['BANK_STMT', 'UBS Switzerland AG', '2026-11-30', 0n, IBAN, []]);
    assert.deepEqual(cardCharges(STATEMENT), [], 'an account statement is not a card bill');
});

const camt = (entries: Array<[string, string, string]>) => `<?xml version="1.0"?><Document><BkToCstmrStmt><Stmt><Id>S1</Id><Acct><Id><IBAN>${IBAN}</IBAN></Id><Ccy>CHF</Ccy></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">1200.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-11-01</Dt></Dt></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">1237.05</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-11-06</Dt></Dt></Bal>
${entries.map(([date, sign, amount], i) => `<Ntry><Amt Ccy="CHF">${amount}</Amt><CdtDbtInd>${sign}</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>${date}</Dt></BookgDt><ValDt><Dt>${date}</Dt></ValDt><AcctSvcrRef>REF${i}</AcctSvcrRef></Ntry>`).join('\n')}
</Stmt></BkToCstmrStmt></Document>`;
const CAMT = camt([['2026-11-02', 'DBIT', '12.95'], ['2026-11-05', 'CRDT', '50.00']]);

async function withServer(run: (api: { send: (method: string, path: string, body?: unknown) => Promise<any>; upload: (text: string) => Promise<any>; restart: () => Promise<void>; store: SqliteVaultRepository }) => Promise<void>) {
    const dir = mkdtempSync(join(tmpdir(), 'ubs-'));
    const sqlitePath = join(dir, 'x.sqlite');
    const start = async () => {
        const server = createSinghGlobalServer({ sqlitePath, vaultDir: join(dir, 'vault'), seedFixtures: false });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        return server;
    };
    const stop = async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    };
    let server = await start();
    const send = async (method: string, path: string, body?: unknown) => {
        const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
        return res.json();
    };
    const store = new SqliteVaultRepository(sqlitePath);
    try {
        await run({
            send,
            upload: (text) => send('POST', '/upload/document', { filename: 'auszug.txt', contentBase64: Buffer.from(text).toString('base64') }),
            restart: async () => {
                await stop();
                server = await start();
            },
            store,
        });
    } finally {
        await store.close();
        await stop();
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

test('uploading the PDF adds the account and its payments', () => withServer(async ({ send, upload }) => {
    const first = await upload(STATEMENT);
    assert.deepEqual(first.statement, { bankId: 'ubs', iban: IBAN, read: true, insertedTransactions: 5 });
    const { accounts } = await send('GET', '/overview');
    assert.deepEqual(accounts.map((a: any) => [a.bankId, a.iban, a.txCount]), [['ubs', IBAN, 5]]);
    assert.equal((await upload(STATEMENT)).duplicate, true);
    assert.equal((await send('GET', '/overview')).accounts[0].txCount, 5);
    const { months } = await send('GET', '/spending');
    assert.deepEqual(months.map((m: any) => [m.month, m.inSwiss, m.outSwiss]), [['2026-11', "3'050.00", "1'162.95"]]);

    const broken = await upload(STATEMENT.replace('3 000.00', '3 0o0.00'));
    assert.deepEqual(broken.statement, { bankId: 'ubs', iban: IBAN, read: false, insertedTransactions: 0 });
    assert.equal((await upload('Muster AG\nRechnung\nTotal CHF 20.00')).statement, null);
}));

test('the bank file and the PDF never count a payment twice', () => withServer(async ({ send, upload, store }) => {
    const refs = async () => {
        await store.init();
        return (await store.listTransactions()).map((t) => t.acctSvcrRef.replace(/^UBSPDF-.*/, 'PDF'));
    };
    await upload(STATEMENT);
    await send('POST', '/upload/statement', { filename: 'ubs.xml', xml: CAMT });
    assert.deepEqual(await refs(), ['REF0', 'REF1', 'PDF', 'PDF', 'PDF']);
    // The other way round, with a second copy of the PDF.
    assert.equal((await upload(`${STATEMENT}\n `.replace('Beispielweg 2', 'Beispielweg 3'))).statement.insertedTransactions, 0);
    assert.deepEqual(await refs(), ['REF0', 'REF1', 'PDF', 'PDF', 'PDF']);
}));

test('a statement that is already in the archive is imported at the next start', () => withServer(async ({ send, restart, store }) => {
    await send('GET', '/overview');
    await store.init();
    const old = { asn: 0, date: '2026-11-01', docType: 'BANK_STMT', correspondent: 'UBS Switzerland AG', currency: 'CHF', amountMinor: 305000n, qrrReference: null, iban: IBAN, tags: ['2026'], storagePath: '', status: 'A', guessed: [] } as const;
    const { documents } = await store.insertDocuments([
        { ...old, tags: ['2026'], guessed: [], sha256: 'b'.repeat(64), sourceFile: 'a.pdf' },
        { ...old, tags: ['2026'], guessed: [], sha256: 'c'.repeat(64), sourceFile: 'b.pdf' },
    ]);
    for (const { asn } of documents) await store.saveDocumentText(asn, STATEMENT);
    await store.recordAudit({ actorType: 'user', action: 'update_document_metadata', entityType: 'document', metadata: { asn: 2, changes: { amount: ['CHF 0.00', 'CHF 3050.00'], date: ['2026-12-01', '2026-11-01'] } } });
    await restart();
    let overview = await send('GET', '/overview');
    for (let i = 0; i < 100 && overview.dms.documents.find((d: any) => d.asn === 1).date !== '2026-11-30'; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        overview = await send('GET', '/overview');
    }
    assert.deepEqual(overview.accounts.map((a: any) => [a.iban, a.txCount]), [[IBAN, 5]]);
    const details = Object.fromEntries(overview.dms.documents.map((d: any) => [d.asn, [d.date, d.amountFormatted]]));
    assert.deepEqual(details[1], ['2026-11-30', '0.00']);
    assert.deepEqual(details[2], ['2026-11-01', '3050.00'], 'what you typed stays');
}));
