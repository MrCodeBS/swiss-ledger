import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { type BillDocument, listBills } from '../src/bills/bills.ts';
import { openBills } from '../src/bills/due.ts';
import { openBillsWithCobol } from '../src/cobol/bills.ts';
import { resolveBinary } from '../src/cobol/client.ts';
import { localDate } from '../src/domain/local-date.ts';
import type { Currency, NormalizedTransaction } from '../src/domain/types.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const TODAY = '2026-12-29';

const doc = (asn: number, extra: Partial<BillDocument> = {}): BillDocument => ({
    asn, sha256: '', date: '2026-12-01', docType: 'INVOICE', correspondent: 'Muster Telecom AG', currency: 'CHF', amountMinor: 5900n, qrrReference: null, iban: null,
    tags: [], storagePath: '', status: 'A', sourceFile: '', text: 'Muster Telecom AG\nRechnungsdatum 01.12.2026\nZahlbar bis 31.12.2026\nTotal CHF 59.00', ...extra,
});
const tx = (bookingDate: string, counterpartyName: string, amountMinor = 5900n, extra: Partial<NormalizedTransaction> = {}): NormalizedTransaction => ({
    bankId: 'zkb', accountIban: 'CH1', bookingStatus: 'BOOKED', creditDebit: 'DBIT', currency: 'CHF', amountMinor, bookingDate, valueDate: null,
    acctSvcrRef: `${bookingDate}${counterpartyName}`, ntryRef: null, counterpartyName, counterpartyIban: null, qrReference: null, qrReferenceType: null,
    qrReferenceValid: null, remittanceInfo: null, sourceFile: '', ...extra,
});
const bills = (documents: BillDocument[], transactions: NormalizedTransaction[] = [], links: Array<{ asn: number; txRef: string; strategy: string }> = []) =>
    listBills({ documents, transactions, links, today: TODAY });

test('finds bills among the documents', () => {
    const asns = bills([
        doc(1),
        doc(2, { docType: 'RECEIPT' }),
        doc(3, { docType: 'BANK_STMT' }),
        doc(4, { docType: 'HEALTH' }),
        doc(5, { docType: 'HEALTH', text: 'Arztbericht' }),
        doc(6, { amountMinor: 0n }),
        doc(7, { docType: 'UTILITIES', text: '' }),
        doc(8, { docType: 'CONTRACT', text: 'Der Preis ist zahlbar innert 30 Tagen' }),
        doc(9, { docType: 'BANK_STMT', text: 'Swisscard AECS GmbH\n05.12.2026   Coop Zürich   59.00' }),
        doc(10, { docType: 'RECEIPT', paymentStatus: 'OPEN' }),
        doc(11, { paymentStatus: 'NOT_A_BILL' }),
    ]).map((b) => b.asn).sort((a, b) => a - b);
    assert.deepEqual(asns, [1, 4, 7, 9, 10]);
});

test('reads until when a bill has to be paid', () => {
    const due = (text: string) => bills([doc(1, { text })])[0].dueDate;
    assert.equal(due('Zahlbar bis 15.01.2027'), '2027-01-15');
    assert.equal(due('Rechnungsdatum 05.12.2026\nZahlbar innert 30 Tagen'), '2027-01-04');
    assert.equal(due('Zahlbar innert 10 Tagen'), '2026-12-11', 'counted from the date of the document');
    assert.equal(due('Vielen Dank für Ihren Einkauf'), null);
});

test('a bill is paid when the payment is found', () => {
    const status = (payments: NormalizedTransaction[], extra: Partial<BillDocument> = {}) => {
        const [b] = bills([doc(1, extra)], payments);
        return [b.status, b.paidOn, b.automatic];
    };
    const open = ['OPEN', null, true];
    assert.deepEqual(status([tx('2026-12-20', 'MUSTER TELECOM')]), ['PAID', '2026-12-20', true]);
    assert.deepEqual(status([tx('2026-12-20', 'Jemand', 5900n, { remittanceInfo: 'E-Banking, Muster Telecom AG' })]), ['PAID', '2026-12-20', true]);
    assert.deepEqual(status([tx('2026-12-20', 'Andere Firma AG')]), open, 'the same amount to someone else');
    assert.deepEqual(status([tx('2026-12-20', 'Muster Telecom', 5901n)]), open);
    assert.deepEqual(status([tx('2026-11-30', 'Muster Telecom')]), open, 'paid before the bill was written');
    assert.deepEqual(status([tx('2026-12-20', 'Muster Telecom', 5900n, { creditDebit: 'CRDT' })]), open);
    assert.deepEqual(status([tx('2026-12-20', 'Muster Telecom', 5900n, { bookingStatus: 'PENDING' })]), open);

    const reference = [{ asn: 1, txRef: '2026-12-20Jemand', strategy: 'EXACT_QRR' }];
    assert.equal(bills([doc(1)], [tx('2026-12-20', 'Jemand')], reference)[0].status, 'PAID', 'the QR reference is proof enough');
    assert.equal(bills([doc(1)], [tx('2026-12-20', 'Jemand')], [{ ...reference[0], strategy: 'AMOUNT_DATE' }])[0].status, 'OPEN', 'amount and date are not');

    // Paid with the credit card.
    const card = doc(2, { docType: 'BANK_STMT', amountMinor: 0n, text: 'Swisscard AECS GmbH\n14.12.2026   MUSTER TELECOM ZUERICH   59.00' });
    assert.deepEqual(bills([doc(1), card]).map((b) => [b.asn, b.status, b.paidOn]), [[1, 'PAID', '2026-12-14']]);
});

test('one payment settles one bill', () => {
    const [first, second] = [doc(1, { date: '2026-11-01' }), doc(2)];
    const found = bills([second, first], [tx('2026-12-20', 'Muster Telecom')]);
    assert.deepEqual(found.map((b) => [b.asn, b.status]), [[2, 'OPEN'], [1, 'PAID']], 'the older bill is paid first');
});

test('what you choose wins over what was found', () => {
    const [paid, skipped, reopened] = [
        doc(1, { paymentStatus: 'PAID', paidOn: '2026-12-05' }),
        doc(2, { paymentStatus: 'NOT_NEEDED' }),
        doc(3, { paymentStatus: 'OPEN' }),
    ].map((d) => bills([d], [tx('2026-12-20', 'Muster Telecom')])[0]);
    assert.deepEqual([paid.status, paid.paidOn, paid.automatic], ['PAID', '2026-12-05', false]);
    assert.deepEqual([skipped.status, skipped.paidOn], ['NOT_NEEDED', null]);
    assert.deepEqual([reopened.status, reopened.automatic], ['OPEN', false]);
});

test('open bills come first, the most urgent one on top', () => {
    const text = (due: string) => `Zahlbar bis ${due}`;
    const list = bills([
        doc(1, { text: '' }), doc(2, { text: text('05.01.2027') }), doc(3, { text: text('20.12.2026') }), doc(4, { paymentStatus: 'PAID' }),
        // Scanned years later, so nobody still has to pay it.
        doc(5, { date: '2023-02-01', text: text('01.03.2023') }), doc(6, { date: '2023-02-01', text: '', paymentStatus: 'OPEN' }),
    ]);
    assert.deepEqual(list.map((b) => [b.asn, b.old]), [[3, false], [2, false], [6, false], [1, false], [4, false], [5, true]]);
});

const open = (no: number, currency: Currency, amountMinor: bigint, dueDate: string | null) => ({ no, currency, amountMinor, dueDate });

test('adds up what is open and overdue', () => {
    const result = openBills([open(1, 'CHF', 5900n, '2026-12-28'), open(2, 'CHF', 10005n, '2026-12-29'), open(3, 'EUR', 100n, null), open(4, 'CHF', 1n, '2027-03-01')], TODAY);
    assert.deepEqual([...result.daysLeft], [[1, -1], [2, 0], [3, null], [4, 62]]);
    assert.deepEqual(result.totals, [
        { currency: 'CHF', bills: 3, amountMinor: 15906n, overdue: 1, overdueMinor: 5900n },
        { currency: 'EUR', bills: 1, amountMinor: 100n, overdue: 0, overdueMinor: 0n },
    ]);
    assert.deepEqual(openBills([], TODAY).totals, []);
    assert.throws(() => openBills([open(1, 'CHF', 1n, '2026-02-29')], TODAY), /date/);
});

test('COBOL and TypeScript agree on open bills', { skip: !resolveBinary('open_bills') && 'needs GnuCOBOL' }, () => {
    const many = Array.from({ length: 250 }, (_, i) =>
        open(i + 1, (['CHF', 'EUR', 'USD'] as const)[i % 3], BigInt(i * 7919 + 1), i % 5 === 0 ? null : `${2024 + (i % 5)}-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`));
    for (const list of [many, many.slice(0, 1), []]) {
        const { engine, ...result } = openBillsWithCobol(list, TODAY);
        if (list.length > 0) assert.equal(engine, 'gnucobol');
        assert.deepEqual(result, openBills(list, TODAY));
    }
});

test('the server keeps the status of a bill', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bills-'));
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault'), seedFixtures: false });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const send = async (method: string, path: string, body?: unknown): Promise<any> => {
        const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, ...(await res.json()) };
    };
    const only = async () => (await send('GET', '/bills')).bills[0];
    try {
        const day = localDate();
        const text = `Muster Telecom AG\nRechnung\nRechnungsdatum ${day}\nZahlbar innert 30 Tagen\nTotal CHF 59.00`;
        const { document } = await send('POST', '/upload/document', { filename: 'rechnung.txt', contentBase64: Buffer.from(text).toString('base64') });
        const found = await send('GET', '/bills');
        assert.deepEqual(found.totals, [{ currency: 'CHF', bills: 1, amountSwiss: '59.00', overdue: 0, overdueSwiss: '0.00' }]);
        assert.deepEqual([found.bills[0].status, found.bills[0].automatic, found.bills[0].daysLeft, found.bills[0].amountSwiss], ['OPEN', true, 30, '59.00']);

        const path = `/documents/${document.asn}`;
        assert.equal((await send('PATCH', path, { paymentStatus: 'PAID' })).document.paymentStatus, 'PAID');
        assert.deepEqual([(await only()).status, (await only()).paidOn, (await only()).automatic], ['PAID', day, false]);
        assert.deepEqual((await send('GET', '/bills')).totals, []);
        await send('PATCH', path, { correspondent: 'Muster AG' });
        assert.equal((await only()).status, 'PAID', 'other changes leave it alone');
        await send('PATCH', path, { paymentStatus: 'NOT_NEEDED' });
        assert.deepEqual([(await only()).status, (await only()).paidOn], ['NOT_NEEDED', null]);
        await send('PATCH', path, { paymentStatus: 'NOT_A_BILL' });
        assert.deepEqual((await send('GET', '/bills')).bills, []);
        await send('PATCH', path, { paymentStatus: '' });
        assert.deepEqual([(await only()).status, (await only()).automatic], ['OPEN', true]);
        assert.equal((await send('PATCH', path, { paymentStatus: 'MAYBE' })).status, 400);

        const { entries } = await send('GET', '/audit');
        assert.ok(entries.some((e: any) => e.action === 'update_document_metadata' && e.details.changes.payment?.join() === ',PAID'));
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
