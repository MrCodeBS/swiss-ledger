import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkRunningBalance } from '../src/cobol/balance.ts';
import { resolveBinary } from '../src/cobol/client.ts';
import { parseRevolut } from '../src/connectors/revolut-parser.ts';
import { readXlsxRows } from '../src/connectors/xlsx-reader.ts';
import { SqliteVaultRepository } from '../src/db/sqlite-repository.ts';
import { runningBalance } from '../src/domain/running-balance.ts';
import type { NormalizedTransaction } from '../src/domain/types.ts';
import { createZip } from '../src/export/zip.ts';
import { spendingByMonth } from '../src/spending/months.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const ENGLISH = `Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance
TOPUP,Current,2026-11-01 08:00:00,2026-11-01 08:00:05,Top-Up by *1234,200.00,0.00,CHF,COMPLETED,250.00
CARD_PAYMENT,Current,2026-11-02 12:10:00,2026-11-03 03:00:00,"Muster Café, Bern",-12.50,0.00,CHF,COMPLETED,237.50
ATM,Current,2026-11-04 10:00:00,2026-11-04 10:00:01,Cash withdrawal at Muster,-100.00,2.00,CHF,COMPLETED,135.50
CARD_REFUND,Current,2026-11-05 10:00:00,2026-11-06 03:00:00,Zalando,30.00,0.00,CHF,COMPLETED,165.50
CARD_PAYMENT,Current,2026-11-07 10:00:00,,Coop,-9.00,0.00,CHF,PENDING,
CARD_PAYMENT,Current,2026-11-07 11:00:00,,Hotel Muster,-90.00,0.00,CHF,REVERTED,
TRANSFER,Pocket,2026-11-07 12:00:00,2026-11-07 12:00:00,To CHF Holiday,20.00,0.00,CHF,COMPLETED,20.00
`;
const GERMAN = `\ufeffArt;Produkt;Datum des Beginns;Datum des Abschlusses;Beschreibung;Betrag;Gebühr;Währung;Status;Saldo
Kartenzahlung;Aktuell;2026-11-02 12:10:00;2026-11-03 03:00:00;"Muster ""Café""";-1.012,50;0,00;EUR;ABGESCHLOSSEN;237,50
Kartenzahlung;Aktuell;2026-11-07 10:00:00;;Coop;-9,00;0,00;EUR;AUSSTEHEND;
`;
const HEAD = ENGLISH.split('\n')[0];
const csv = (...rows: string[]) => Buffer.from([HEAD, ...rows].join('\n'));
const parse = (text: string | Buffer) => parseRevolut(Buffer.from(text), 'revolut.csv');

test('reads a statement and leaves out what has not happened', () => {
    const { statement, skipped } = parse(ENGLISH);
    assert.equal(skipped, 3);
    assert.deepEqual([statement.bankId, statement.accountIban, statement.currency], ['revolut', 'REVOLUT-CHF', 'CHF']);
    assert.deepEqual([statement.openingBalance?.signedMinor, statement.closingBalance?.signedMinor, statement.closingBalance?.date], [5000n, 16550n, '2026-11-06']);
    assert.deepEqual(
        statement.transactions.map((t) => [t.bookingDate, t.valueDate, t.creditDebit, t.amountMinor, t.counterpartyName]),
        [
            ['2026-11-01', '2026-11-01', 'CRDT', 20000n, 'Top-Up by *1234'],
            ['2026-11-03', '2026-11-02', 'DBIT', 1250n, 'Muster Café, Bern'],
            ['2026-11-04', '2026-11-04', 'DBIT', 10200n, 'Cash withdrawal at Muster'],
            ['2026-11-06', '2026-11-05', 'CRDT', 3000n, 'Zalando'],
        ],
    );
    assert.match(statement.transactions[2].remittanceInfo ?? '', /fee 2\.00/i, 'the fee is part of the amount and named');
});

test('reads German headings, semicolons and commas', () => {
    const { statement, skipped } = parse(GERMAN);
    assert.equal(skipped, 1);
    assert.deepEqual([statement.accountIban, statement.openingBalance?.signedMinor], ['REVOLUT-EUR', 125000n]);
    assert.deepEqual(statement.transactions.map((t) => [t.amountMinor, t.counterpartyName]), [[101250n, 'Muster "Café"']]);
});

test('works out the order from the balances', () => {
    const lines = ENGLISH.trim().split('\n');
    const newestFirst = [lines[0], ...lines.slice(1).reverse()].join('\n');
    const byStart = csv(
        'CARD_PAYMENT,Current,2026-11-01 09:00:00,2026-11-05 03:00:00,A,-5.00,0.00,CHF,COMPLETED,85.00',
        'CARD_PAYMENT,Current,2026-11-02 09:00:00,2026-11-03 03:00:00,B,-10.00,0.00,CHF,COMPLETED,90.00',
    );
    for (const [file, open, close] of [[newestFirst, 5000n, 16550n], [byStart, 10000n, 8500n]] as const) {
        const { statement } = parse(file);
        assert.deepEqual([statement.openingBalance?.signedMinor, statement.closingBalance?.signedMinor], [open, close]);
    }
});

test('a missing row is noticed', () => {
    const rows = [{ amountMinor: 1000n, balanceMinor: 1000n }, { amountMinor: -300n, balanceMinor: 700n }, { amountMinor: -100n, balanceMinor: 550n }, { amountMinor: 50n, balanceMinor: 600n }];
    assert.deepEqual(runningBalance(rows), { openingMinor: 0n, closingMinor: 600n, firstBreak: 3 });
    assert.deepEqual(runningBalance(rows.slice(0, 2)), { openingMinor: 0n, closingMinor: 700n, firstBreak: null });
    assert.equal(parse(ENGLISH).brokenOn, null);
    assert.equal(parse(ENGLISH.split('\n').filter((l) => !l.includes('Café')).join('\n')).brokenOn, '2026-11-04');
});

test('COBOL and TypeScript check the balances alike', { skip: !resolveBinary('running_balance') && 'needs GnuCOBOL' }, () => {
    const cases = [
        [{ amountMinor: 1000n, balanceMinor: 1000n }, { amountMinor: -1301n, balanceMinor: -301n }],
        [{ amountMinor: -1n, balanceMinor: 5n }, { amountMinor: -1n, balanceMinor: 5n }, { amountMinor: 1n, balanceMinor: 9n }],
        [{ amountMinor: 123456789012n, balanceMinor: 123456789013n }],
    ];
    for (const rows of cases) assert.deepEqual(checkRunningBalance(rows), { ...runningBalance(rows), engine: 'gnucobol' });
});

test('overlapping files give the same references and identical payments are kept', () => {
    const twice = [
        'CARD_PAYMENT,Current,2026-11-02 09:00:10,2026-11-03 03:00:00,Bar,-5.00,0.00,CHF,COMPLETED,95.00',
        'CARD_REFUND,Current,2026-11-02 09:00:20,2026-11-03 03:00:00,Bar,5.00,0.00,CHF,COMPLETED,100.00',
        'CARD_PAYMENT,Current,2026-11-02 09:00:30,2026-11-03 03:00:00,Bar,-5.00,0.00,CHF,COMPLETED,95.00',
    ];
    const refs = (file: Buffer) => parse(file).statement.transactions.map((t) => t.acctSvcrRef);
    const all = refs(csv(...twice));
    assert.equal(new Set(all).size, 3);
    const german = twice.map((l) => l.replace('CARD_PAYMENT', 'Kartenzahlung').replace('COMPLETED', 'ABGESCHLOSSEN'));
    assert.deepEqual(refs(csv(...german, 'CARD_PAYMENT,Current,2026-11-09 09:00:00,2026-11-10 03:00:00,Coop,-1.00,0.00,CHF,COMPLETED,94.00')).slice(0, 3), all, 'in either language');
});

test('says what is wrong with other files', () => {
    assert.throws(() => parse('Datum;Text;Betrag\n1;2;3'), /not a Revolut statement/i);
    assert.throws(() => parse(''), /not a Revolut statement/i);
    const row = (currency: string, amount = '-5.00', date = '2026-11-03 03:00:00') => `CARD_PAYMENT,Current,2026-11-02 09:00:10,${date},Bar,${amount},0.00,${currency},COMPLETED,95.00`;
    assert.throws(() => parse(csv(row('GBP'))), /GBP.*CHF, EUR and USD/);
    assert.throws(() => parse(csv(row('CHF'), row('EUR'))), /one account/i);
    assert.throws(() => parse(csv(row('CHF', 'abc'))), /row 2/i);
    assert.throws(() => parse(csv(row('CHF', '-5.00', '03/11/2026'))), /row 2/i);
    assert.throws(() => parse(csv(row('CHF', '-5.00', '2026-13-45 03:00:00'))), /row 2/i);
    assert.throws(() => parse(csv('CARD_PAYMENT,Current,2026-11-07 10:00:00,,Coop,-9.00,0.00,CHF,PENDING,')), /no completed/i);
    assert.throws(() => parse(Buffer.from([0xd0, 0xcf, 0x11, 0xe0])), /xlsx or CSV/i);
});

const HEADINGS = HEAD.split(',');
const col = (i: number) => String.fromCharCode(65 + i);
function xlsx(rows: Array<Array<string | number>>): Buffer {
    const shared: string[] = [];
    const cell = (v: string | number, r: number, c: number) => {
        if (v === '') return `<c r="${col(c)}${r}" s="1"/>`;
        if (typeof v === 'number') return `<c r="${col(c)}${r}"><v>${v}</v></c>`;
        shared.push(v);
        return `<c r="${col(c)}${r}" t="s"><v>${shared.length - 1}</v></c>`;
    };
    const sheet = rows.map((row, r) => `<row r="${r + 1}">${row.map((v, c) => cell(v, r + 1, c)).join('')}</row>`).join('');
    const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
    return createZip([
        { path: 'xl/workbook.xml', data: Buffer.from('<workbook/>') },
        { path: 'xl/sharedStrings.xml', data: Buffer.from(`<sst>${shared.map((s) => `<si><t xml:space="preserve">${escape(s)}</t></si>`).join('')}</sst>`) },
        { path: 'xl/worksheets/sheet1.xml', data: Buffer.from(`<worksheet><sheetData>${sheet}</sheetData></worksheet>`) },
    ]);
}

test('an Excel file gives the same entries as the CSV file', () => {
    const file = xlsx([
        HEADINGS,
        // 46328.5 is noon on 2 November 2026.
        ['CARD_PAYMENT', 'Current', 46328.5, 46329.125, 'Müller & Co <Bern>', -12.499999999999998, 0, 'CHF', 'COMPLETED', 237.5],
        ['CARD_PAYMENT', 'Current', 46330.5, '', 'Coop', -9, 0, 'CHF', 'PENDING', ''],
    ]);
    const fromExcel = parse(file).statement.transactions;
    const fromCsv = parse(csv('CARD_PAYMENT,Current,2026-11-02 12:00:00,2026-11-03 03:00:00,Müller & Co <Bern>,-12.50,0.00,CHF,COMPLETED,237.50')).statement.transactions;
    assert.deepEqual(fromExcel, fromCsv);
});

test('an Excel file that unpacks too large or is damaged is refused', () => {
    const bomb = createZip([{ path: 'xl/worksheets/sheet1.xml', data: Buffer.alloc(60 * 1024 * 1024, ' ') }]);
    assert.ok(bomb.length < 200_000);
    assert.throws(() => readXlsxRows(bomb), /could not be read/i);
    assert.throws(() => readXlsxRows(xlsx([HEADINGS]).subarray(0, 80)), /could not be read/i);
    assert.throws(() => readXlsxRows(createZip([{ path: 'a.txt', data: Buffer.from('a') }])), /could not be read/i);
});

const tx = (extra: Partial<NormalizedTransaction>): NormalizedTransaction => ({
    bankId: 'zkb', accountIban: 'CH1', bookingStatus: 'BOOKED', creditDebit: 'DBIT', currency: 'CHF', amountMinor: 20000n, bookingDate: '2026-11-01', valueDate: null,
    acctSvcrRef: 'x', ntryRef: null, counterpartyName: null, counterpartyIban: null, qrReference: null, qrReferenceType: null,
    qrReferenceValid: null, remittanceInfo: null, sourceFile: '', ...extra,
});
const OWN = ['CH1', 'REVOLUT-CHF'];

test('top-ups, exchanges and pockets are neither income nor spending', () => {
    const { statement } = parse(csv(
        'TOPUP,Current,2026-11-01 08:00:00,2026-11-01 08:00:05,Top-Up by *1234,200.00,0.00,CHF,COMPLETED,200.00',
        'TOPUP,Current,2026-11-01 09:00:00,2026-11-01 09:00:05,Apple Pay Top-Up by *1234,50.00,0.00,CHF,COMPLETED,250.00',
        'EXCHANGE,Current,2026-11-02 08:00:00,2026-11-02 08:00:05,Exchanged to EUR,-100.00,0.00,CHF,COMPLETED,150.00',
        'TRANSFER,Current,2026-11-02 09:00:00,2026-11-02 09:00:05,To pocket CHF Holiday,-20.00,0.00,CHF,COMPLETED,130.00',
        'TOPUP,Current,2026-11-03 08:00:00,2026-11-03 08:00:05,Payment from Muster AG,1000.00,0.00,CHF,COMPLETED,1130.00',
        'CARD_PAYMENT,Current,2026-11-04 08:00:00,2026-11-04 08:00:05,Pocket Shop Bern,-30.00,0.00,CHF,COMPLETED,1100.00',
    ));
    const [month] = spendingByMonth(statement.transactions, OWN);
    assert.deepEqual([month.inMinor, month.outMinor, month.transfers], [100000n, 3000n, 4]);
    assert.equal(statement.transactions[4].counterpartyName, 'Muster AG');
});

test('money sent from the own bank to Revolut is not spending', () => {
    const payment = tx({ counterpartyName: 'Revolut**1234*', acctSvcrRef: 'a' });
    assert.equal(spendingByMonth([payment], OWN).length, 0);
    assert.equal(spendingByMonth([payment], ['CH1'])[0].outMinor, 20000n, 'without a Revolut account here it stays visible');

    const arrived = { bankId: 'revolut', accountIban: 'REVOLUT-CHF', creditDebit: 'CRDT', bookingDate: '2026-11-03', counterpartyName: 'Hans Muster', acctSvcrRef: 'b' } as const;
    for (const name of ['MUSTER HANS', 'Revolut Bank UAB']) {
        const both = spendingByMonth([tx({ counterpartyName: name }), tx(arrived)], OWN);
        assert.deepEqual(both, [], name);
    }
    // The same amount from a friend and to a shop is not a transfer.
    const [month] = spendingByMonth([tx({ counterpartyName: 'Coop' }), tx(arrived)], OWN);
    assert.deepEqual([month.inMinor, month.outMinor, month.transfers], [20000n, 20000n, 0]);
    // One payment out explains only one payment in.
    const [two] = spendingByMonth([tx({ counterpartyName: 'Hans Muster' }), tx(arrived), tx({ ...arrived, acctSvcrRef: 'c' })], OWN);
    assert.deepEqual([two.inMinor, two.outMinor, two.transfers], [20000n, 0n, 2]);
});

test('an older statement does not replace a newer balance', async () => {
    const repo = new SqliteVaultRepository(':memory:');
    await repo.init();
    const newer = csv('CARD_PAYMENT,Current,2026-11-02 09:00:10,2026-11-03 03:00:00,Bar,-5.00,0.00,CHF,COMPLETED,95.00');
    const older = csv('CARD_PAYMENT,Current,2026-10-02 09:00:10,2026-10-03 03:00:00,Bar,-5.00,0.00,CHF,COMPLETED,40.00');
    await repo.upsertStatement(parse(newer).statement, true);
    assert.equal((await repo.upsertStatement(parse(older).statement, false)).insertedTransactions, 1);
    const [account] = await repo.listAccounts();
    assert.deepEqual([account.closingBalanceMinor, account.balanceAsOf, account.balanced, account.txCount], [9500n, '2026-11-03', true, 2]);
    await repo.close();
});

test('a Revolut file can be uploaded like any statement', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'revolut-'));
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault'), seedFixtures: false });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const upload = async (filename: string, data: Buffer, bankId?: string) => {
        const res = await fetch(`${base}/api/upload/statement`, { method: 'POST', body: JSON.stringify({ filename, bankId, contentBase64: data.toString('base64') }) });
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    try {
        const first = await upload('account-statement.csv', Buffer.from(ENGLISH));
        assert.equal(first.status, 201);
        assert.deepEqual(first.body, { duplicate: false, bankId: 'revolut', iban: 'REVOLUT-CHF', balanced: true, insertedTransactions: 4, skipped: 3 });
        assert.equal((await upload('again.csv', Buffer.from(ENGLISH), 'zkb')).body.duplicate, true);
        const euro = await upload('euro.csv', Buffer.from(GERMAN));
        assert.equal(euro.status, 201);
        const gap = await upload('gap.csv', csv(
            'CARD_PAYMENT,Current,2026-12-02 09:00:10,2026-12-03 03:00:00,Bar,-5.00,0.00,USD,COMPLETED,95.00',
            'CARD_PAYMENT,Current,2026-12-04 09:00:10,2026-12-05 03:00:00,Bar,-5.00,0.00,USD,COMPLETED,80.00',
        ));
        assert.deepEqual([gap.status, gap.body.balanced, gap.body.brokenOn], [201, false, '2026-12-05']);

        const wrongBank = await upload('x.xml', Buffer.from('<Document/>'), 'revolut');
        assert.deepEqual([wrongBank.status, /Excel or CSV/.test(String(wrongBank.body.error))], [400, true]);
        const other = await upload('list.csv', Buffer.from('a;b\n1;2'));
        assert.equal(other.status, 400);
        assert.match(String(other.body.error), /not a Revolut statement/i);

        const overview = (await (await fetch(`${base}/api/overview`)).json()) as {
            totalLiquiditySwiss: string;
            otherBalances: Array<{ currency: string; amount: string }>;
            banks: Array<{ name: string; accounts: number }>;
        };
        assert.equal(overview.totalLiquiditySwiss, '165.50', 'euros are not added to francs');
        assert.deepEqual(overview.otherBalances, [{ currency: 'EUR', amount: '237.50' }, { currency: 'USD', amount: '80.00' }]);
        assert.deepEqual(overview.banks.map((b) => [b.name, b.accounts]), [['Revolut', 3]]);
        const { months } = (await (await fetch(`${base}/api/spending`)).json()) as { months: Array<{ currency: string; month: string; outSwiss: string }> };
        assert.equal(months.find((m) => m.currency === 'CHF')?.outSwiss, '114.50');
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('the page accepts Revolut files', () => {
    const page = readFileSync('public/index.html', 'utf8');
    for (const [, accept] of page.matchAll(/type="file"[^>]*accept="([^"]*\.xml[^"]*)"/g)) assert.match(accept, /\.csv,\.xlsx/);
});
