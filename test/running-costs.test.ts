import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveBinary } from '../src/cobol/client.ts';
import { regularCostsWithCobol, totalCostsWithCobol } from '../src/cobol/running-costs.ts';
import type { NormalizedTransaction } from '../src/domain/types.ts';
import { parsePolicyForm } from '../src/insurance/policy.ts';
import { costInText } from '../src/running-costs/document-costs.ts';
import { type CostDocument, runningCosts } from '../src/running-costs/overview.ts';
import { type FixedCost, type PaymentSeries, regularCosts, totalCosts } from '../src/running-costs/regular.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const AS_OF = '2026-12-29';
const series = (...payments: Array<[string, bigint]>): PaymentSeries => payments.map(([date, amountMinor]) => ({ date, amountMinor }));

const MONTHLY = series(['2026-10-01', 1890n], ['2026-11-02', 1890n], ['2026-12-01', 1890n]);
const CASES: Array<[string, PaymentSeries, ReturnType<typeof regularCosts>[number]]> = [
    ['monthly', MONTHLY, { interval: 'MONTH', varies: false, amountMinor: 1890n, yearlyMinor: 22680n }],
    ['twice is a coincidence', MONTHLY.slice(1), null],
    ['a new price', series(['2026-09-28', 5900n], ['2026-10-28', 5900n], ['2026-11-28', 6500n], ['2026-12-28', 6500n]), { interval: 'MONTH', varies: true, amountMinor: 6500n, yearlyMinor: 78000n }],
    ['quarterly', series(['2026-04-01', 8375n], ['2026-07-01', 8375n], ['2026-10-01', 8375n]), { interval: 'QUARTER', varies: false, amountMinor: 8375n, yearlyMinor: 33500n }],
    ['twice a year', series(['2025-12-15', 9000n], ['2026-06-15', 9000n], ['2026-12-15', 9000n]), { interval: 'HALF_YEAR', varies: false, amountMinor: 9000n, yearlyMinor: 18000n }],
    ['the same once a year', series(['2025-03-03', 18500n], ['2026-03-02', 18500n]), { interval: 'YEAR', varies: false, amountMinor: 18500n, yearlyMinor: 18500n }],
    ['about the same a year later', series(['2025-03-03', 18500n], ['2026-03-02', 19000n]), null],
    ['stopped in summer', series(['2026-05-01', 1890n], ['2026-06-01', 1890n], ['2026-07-01', 1890n]), null],
    ['shopping', series(['2026-10-01', 1200n], ['2026-10-09', 4000n], ['2026-11-15', 900n], ['2026-12-16', 7000n]), null],
    ['amounts too far apart', series(['2026-10-01', 2000n], ['2026-11-01', 9000n], ['2026-12-01', 2000n]), null],
    ['a gap and then regular again', series(['2026-06-01', 1890n], ...MONTHLY.map((p): [string, bigint] => [p.date, p.amountMinor])), { interval: 'MONTH', varies: false, amountMinor: 1890n, yearlyMinor: 22680n }],
];

test('finds payments that come back at regular times', () => {
    for (const [name, payments, expected] of CASES) assert.deepEqual(regularCosts([payments], AS_OF), [expected], name);
});

const FIXED: FixedCost[] = [
    { currency: 'CHF', interval: 'MONTH', amountMinor: 1890n },
    { currency: 'EUR', interval: 'YEAR', amountMinor: 1000n },
    { currency: 'CHF', interval: 'YEAR', amountMinor: 18500n },
];

test('adds up costs per month and year', () => {
    assert.deepEqual(totalCosts(FIXED), [
        { currency: 'CHF', monthlyMinor: 3432n, yearlyMinor: 41180n },
        { currency: 'EUR', monthlyMinor: 83n, yearlyMinor: 1000n },
    ]);
    assert.deepEqual(totalCosts([]), []);
});

test('COBOL and TypeScript agree on running costs', { skip: !resolveBinary('running_costs') && 'needs GnuCOBOL' }, () => {
    const all = CASES.map(([, payments]) => payments);
    assert.deepEqual(regularCostsWithCobol(all, AS_OF), { costs: regularCosts(all, AS_OF), engine: 'gnucobol' });
    for (let days = 1; days <= 400; days += 1) {
        const at = (n: number) => new Date(Date.UTC(2024, 0, 1) + n * days * 86_400_000).toISOString().slice(0, 10);
        const pair = [series([at(0), 1000n], [at(1), 1000n], [at(2), 1500n]), series([at(0), 1000n], [at(1), 1000n], [at(2), 1501n])];
        assert.deepEqual(regularCostsWithCobol(pair, at(3)), { costs: regularCosts(pair, at(3)), engine: 'gnucobol' }, `${days} days`);
    }
    assert.deepEqual(totalCostsWithCobol(FIXED), { totals: totalCosts(FIXED), engine: 'gnucobol' });
});

test('reads what a subscription costs from a document', () => {
    assert.deepEqual(costInText('Muster Telecom AG\nIhr Abo Mobile L kostet CHF 59.00 pro Monat'), { currency: 'CHF', interval: 'MONTH', amountMinor: 5900n, subscription: true });
    assert.deepEqual(costInText("Mietvertrag\nMietzins monatlich CHF 1'850.00\nKaution CHF 5'550.00"), { currency: 'CHF', interval: 'MONTH', amountMinor: 185000n, subscription: false });
    assert.deepEqual(costInText('Jahresbeitrag Mitgliedschaft CHF 80.00'), { currency: 'CHF', interval: 'YEAR', amountMinor: 8000n, subscription: true });
    // A wage is not a cost, two prices leave open which one applies, and a price without a period says little.
    assert.equal(costInText('Arbeitsvertrag\nMonatslohn CHF 4500.00 pro Monat\nAbo SBB wird bezahlt'), null);
    assert.equal(costInText('Abo S CHF 29.00 pro Monat\nAbo L CHF 59.00 pro Monat'), null);
    assert.equal(costInText('Abo Mobile CHF 59.00'), null);
});

const pay = (date: string, name: string, amountMinor: bigint, more: Partial<NormalizedTransaction> = {}) =>
    ({ bookingDate: date, bookingStatus: 'BOOKED', creditDebit: 'DBIT', currency: 'CHF', counterpartyName: name, counterpartyIban: null, remittanceInfo: null, amountMinor, bankId: 'zkb', ...more }) as NormalizedTransaction;
const monthly = (name: string, amountMinor: bigint, more?: Partial<NormalizedTransaction>) =>
    ['2026-10-01', '2026-11-01', '2026-12-01'].map((date) => pay(date, name, amountMinor, more));
const bill = (asn: number, date: string, correspondent: string, amountMinor: bigint, text = '', docType = 'INVOICE'): CostDocument =>
    ({ asn, date, correspondent, amountMinor, text, docType, currency: 'CHF', guessed: [] }) as unknown as CostDocument;
const policy = (insurer: string, premium: string, endDate = '2027-12-31') => parsePolicyForm(insurer, { insurer, kind: 'HEALTH', premium, premiumPeriod: 'MONTH', endDate });

test('lists every running cost once', () => {
    const { items, totals } = runningCosts({
        transactions: [
            ...monthly('Netflix International', 1890n),
            ...monthly('Netflix International', 500n),
            ...monthly('Wincasa AG', 185000n),
            ...monthly('Coop', 5000n),
            ...monthly('Muster Krankenkasse AG', 32030n),
            ...monthly('Hans Muster', 20000n, { counterpartyIban: 'CH93 0076 2011 6238 5295 7' }),
            ...monthly('Arbeitgeber AG', 500000n, { creditDebit: 'CRDT' }),
        ],
        ownIbans: ['CH9300762011623852957'],
        policies: [policy('Muster Krankenkasse', '320.30'), policy('Beispiel Versicherung', '10'), policy('Alte Versicherung', '99', '2025-12-31')],
        documents: [
            ...['2026-10-05', '2026-11-05', '2026-12-05'].map((date, i) => bill(i + 1, date, 'Muster Telecom AG', 5900n, 'Abo Mobile CHF 59.00 pro Monat', 'UTILITIES')),
            bill(4, '2026-08-01', 'Fitness Beispiel', 0n, 'Abo Fitness CHF 69.00 pro Monat', 'CONTRACT'),
            bill(5, '2026-08-01', 'Wincasa AG', 0n, 'Mietzins CHF 1850.00 pro Monat', 'CONTRACT'),
        ],
        today: AS_OF,
    });
    assert.deepEqual(items.map((i) => [i.name, i.source, i.subscription, i.counted, i.asn, i.yearlyMinor]), [
        ['Wincasa AG', 'BANK', false, true, null, 2220000n],
        ['Muster Krankenkasse AG', 'BANK', false, true, null, 384360n],
        ['Fitness Beispiel', 'DOCUMENT', true, false, 4, 82800n],
        ['Muster Telecom AG', 'BILLS', true, true, 3, 70800n],
        ['Netflix International', 'BANK', true, true, null, 22680n],
        ['Beispiel Versicherung', 'POLICY', false, true, null, 12000n],
        ['Netflix International', 'BANK', true, true, null, 6000n],
    ]);
    assert.deepEqual(totals, [{ currency: 'CHF', monthlyMinor: 226320n, yearlyMinor: 2715840n }]);
});

test('the server lists running costs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'running-costs-'));
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault'), seedFixtures: false });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    try {
        await post('/insurance', { insurer: 'Muster', kind: 'HEALTH', premium: '320.30', premiumPeriod: 'MONTH' });
        const text = 'Muster Telecom AG\nVertrag\nIhr Abo Mobile L kostet CHF 59.00 pro Monat';
        await post('/upload/document', { filename: 'abo.txt', docType: 'CONTRACT', contentBase64: Buffer.from(text).toString('base64') });
        const { items, totals } = (await (await fetch(`${base}/running-costs`)).json()) as { items: Array<Record<string, unknown>>; totals: unknown };
        assert.deepEqual(items.map((i) => [i.source, i.amountSwiss, i.interval, i.counted, i.asn]), [['POLICY', '320.30', 'MONTH', true, null], ['DOCUMENT', '59.00', 'MONTH', false, 1]]);
        assert.deepEqual(totals, [{ currency: 'CHF', monthlySwiss: '320.30', yearlySwiss: "3'843.60" }]);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
