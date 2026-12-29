import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveBinary } from '../src/cobol/client.ts';
import { monthTotalsWithCobol } from '../src/cobol/spending.ts';
import type { NormalizedTransaction } from '../src/domain/types.ts';
import { spendingCategory } from '../src/spending/categories.ts';
import { spendingByMonth } from '../src/spending/months.ts';
import { monthTotals, type SpendingEntry } from '../src/spending/totals.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const entry = (month: string, category: SpendingEntry['category'], amountMinor: bigint, creditDebit: SpendingEntry['creditDebit'] = 'DBIT', currency: SpendingEntry['currency'] = 'CHF'): SpendingEntry =>
    ({ month, category, amountMinor, creditDebit, currency });

const ENTRIES = [
    entry('2026-11', 'GROCERIES', 6450n),
    entry('2026-11', 'HOUSING', 215000n),
    entry('2026-11', 'GROCERIES', 1005n),
    entry('2026-10', 'GROCERIES', 5000n),
    entry('2026-11', 'OTHER', 685000n, 'CRDT'),
    entry('2026-11', 'TRANSPORT', 2000n, 'DBIT', 'EUR'),
];

test('adds up each month by currency and category', () => {
    assert.deepEqual(monthTotals(ENTRIES), [
        { currency: 'CHF', month: '2026-11', inMinor: 685000n, outMinor: 222455n, categories: [
            { category: 'GROCERIES', entries: 2, outMinor: 7455n },
            { category: 'HOUSING', entries: 1, outMinor: 215000n },
        ] },
        { currency: 'CHF', month: '2026-10', inMinor: 0n, outMinor: 5000n, categories: [{ category: 'GROCERIES', entries: 1, outMinor: 5000n }] },
        { currency: 'EUR', month: '2026-11', inMinor: 0n, outMinor: 2000n, categories: [{ category: 'TRANSPORT', entries: 1, outMinor: 2000n }] },
    ]);
    assert.deepEqual(monthTotals([]), []);
});

test('COBOL and TypeScript add up spending alike', { skip: !resolveBinary('spend_month') && 'needs GnuCOBOL' }, () => {
    for (const entries of [ENTRIES, ENTRIES.slice(0, 1), ENTRIES.slice(4, 5)]) {
        assert.deepEqual(monthTotalsWithCobol(entries), { totals: monthTotals(entries), engine: 'gnucobol' });
    }
});

test('sorts payments by who was paid', () => {
    const cases: Array<[string | null, string | null, string]> = [
        ['Coop Genossenschaft', 'Debitkarte Einkauf Zürich HB', 'GROCERIES'],
        ['Coop Pronto', null, 'GROCERIES'],
        ['Wincasa AG', 'Miete Wohnung Dezember 2026', 'HOUSING'],
        ['Hans Muster', 'Miete Dezember', 'HOUSING'],
        ['Helsana Versicherungen AG', 'Prämienrechnung 11/2026', 'INSURANCE'],
        ['EWZ Elektrizitätswerk der Stadt Zürich', 'Stromrechnung', 'UTILITIES'],
        ['SBB CFF FFS', 'SBB Mobile Ticket Zürich-Bern', 'TRANSPORT'],
        ['Restaurant Muster', null, 'EATING_OUT'],
        ['Steueramt Zürich', null, 'TAXES'],
        [null, 'Bancomat Bezug', 'CASH'],
        ['Viseca Card Services', null, 'CARD'],
        ['Hans Muster', 'Danke', 'OTHER'],
        [null, null, 'OTHER'],
        ['Mietwagen Muster AG', null, 'OTHER'],
        ['Spitalapotheke Muster', null, 'HEALTH'],
    ];
    for (const [name, text, want] of cases) assert.equal(spendingCategory(name, text), want, `${name} / ${text}`);
});

const tx = (bookingDate: string, name: string, amountMinor: bigint, extra: Partial<NormalizedTransaction> = {}): NormalizedTransaction => ({
    bankId: 'zkb', accountIban: 'CH1', bookingStatus: 'BOOKED', creditDebit: 'DBIT', currency: 'CHF', amountMinor, bookingDate, valueDate: null,
    acctSvcrRef: `${bookingDate}${name}${amountMinor}`, ntryRef: null, counterpartyName: name, counterpartyIban: null, qrReference: null, qrReferenceType: null,
    qrReferenceValid: null, remittanceInfo: null, sourceFile: '', ...extra,
});

test('compares a month with the ones before and leaves out transfers between own accounts', () => {
    const months = spendingByMonth(
        [
            tx('2026-08-01', 'Coop', 10000n),
            tx('2026-09-01', 'Coop', 20000n),
            tx('2026-10-01', 'Coop', 30001n),
            tx('2026-10-05', 'Wincasa AG', 100000n),
            tx('2026-11-01', 'Coop', 50000n),
            tx('2026-11-02', 'Eigenes Konto', 99900n, { counterpartyIban: 'CH 2' }),
            tx('2026-11-03', 'Coop', 700n, { bookingStatus: 'PENDING' }),
        ],
        ['CH1', 'CH2'],
    );
    const [november, october] = months;
    assert.deepEqual([november.month, november.outMinor, november.transfers], ['2026-11', 50000n, 1]);
    assert.deepEqual(november.categories.map((c) => [c.category, c.outMinor, c.averageMinor]), [['GROCERIES', 50000n, 20000n], ['HOUSING', 0n, 33333n]]);
    assert.deepEqual(november.categories[0].payments.map((p) => [p.date, p.name, p.amountMinor]), [['2026-11-01', 'Coop', 50000n]]);
    assert.deepEqual(october.categories.map((c) => c.category), ['HOUSING', 'GROCERIES'], 'the largest first');
    assert.equal(months.at(-1)?.categories[0].averageMinor, null, 'nothing to compare the first month with');
    // A month without a statement is unknown, not a month without spending.
    const gap = spendingByMonth([tx('2026-05-01', 'Coop', 10000n), tx('2026-11-01', 'Coop', 500n)], ['CH1']);
    assert.equal(gap[0].categories[0].averageMinor, 10000n);
});

const cardBill = (asn: number, lines: string[], due: string) => ({ asn, text: ['Swisscard AECS GmbH', 'Statement date 20.12.2026', `Balance in our favour CHF ${due}`, ...lines].join('\n') });
const NOVEMBER = cardBill(1, ['24.10.2026   COOP-1234 MUSTERWIL   10.00', '02.11.2026   COOP-1234 MUSTERWIL   30.00', '20.11.2026   BEISPIEL KINO, ZUERICH   20.00'], '60.00');
const DECEMBER = cardBill(2, ['24.11.2026   COOP-1234 MUSTERWIL   10.00', '28.11.2026   YOUR PAYMENT – THANK YOU   60.00', '05.12.2026   VENDING, ZUERICH   2.50', '05.12.2026   VENDING, ZUERICH   2.50'], '15.00');

test('card bills are counted by their charges', () => {
    const [december, november] = spendingByMonth([], [], [NOVEMBER, DECEMBER]);
    // The same drink twice on one bill was bought twice.
    assert.deepEqual([december.month, december.outMinor], ['2026-12', 500n]);
    assert.deepEqual([november.month, november.outMinor], ['2026-11', 6000n]);
    assert.deepEqual(november.categories[0].payments.map((p) => [p.name, p.amountMinor, p.card]), [['COOP-1234 MUSTERWIL', 3000n, true], ['COOP-1234 MUSTERWIL', 1000n, true]]);
    // October is only covered from the 24th, so it is no month to compare with.
    assert.equal(november.categories[0].averageMinor, null);
    assert.equal(december.categories.find((c) => c.category === 'GROCERIES')?.averageMinor, 4000n);
    // A scan of the same bill adds nothing.
    assert.deepEqual(spendingByMonth([], [], [NOVEMBER, DECEMBER, { ...DECEMBER, asn: 3 }]), [december, november, ...spendingByMonth([], [], [NOVEMBER, DECEMBER]).slice(2)]);
});

test('the payment of a card bill does not count again', () => {
    const paid = [
        tx('2026-11-02', 'Swisscard AECS GmbH', 7770n),
        tx('2026-11-28', 'Swisscard AECS GmbH', 6000n),
        tx('2027-01-10', 'Swisscard AECS GmbH', 1500n),
    ];
    const months = spendingByMonth(paid, ['CH1'], [NOVEMBER, DECEMBER]);
    // The bill paid on 2 November was not uploaded, so its payment is all there is to count.
    assert.deepEqual(months.map((m) => [m.month, m.outMinor, m.cardBills]), [['2026-12', 500n, 0], ['2026-11', 13770n, 1], ['2026-10', 1000n, 0]]);
    assert.deepEqual(spendingByMonth(paid, ['CH1']).map((m) => [m.month, m.outMinor]), [['2027-01', 1500n], ['2026-11', 13770n]]);
});

test('the server lists spending from the uploaded statements', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spending-'));
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault') });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/spending`);
        assert.equal(res.status, 200);
        const { months } = (await res.json()) as { months: Array<{ month: string; outSwiss: string; categories: Array<{ category: string; amount: string }> }> };
        const november = months.find((m) => m.month === '2026-11');
        assert.ok(november?.categories.some((c) => c.category === 'GROCERIES' && c.amount === '64.50'));
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
        await fetch(`${base}/upload/document`, { method: 'POST', body: JSON.stringify({ filename: 'karte.txt', contentBase64: Buffer.from('Swisscard AECS GmbH\n05.03.2025   Coop Zürich   12.30').toString('base64') }) });
        const after = (await (await fetch(`${base}/spending`)).json()) as { months: Array<{ month: string; outSwiss: string }> };
        assert.equal(after.months.find((m) => m.month === '2025-03')?.outSwiss, '12.30');
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
