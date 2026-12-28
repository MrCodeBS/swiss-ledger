import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { taxYearTotalsWithCobol } from '../src/cobol/tax-year.ts';
import { type TaxEntry, taxYearTotals } from '../src/export/tax-totals.ts';

const binDir = process.env.COBOL_BIN_DIR;
const compiled = Boolean(binDir) && existsSync(join(binDir ?? '', 'tax_year'));

const entry = (bookingDate: string, amountMinor: bigint, extra: Partial<TaxEntry> = {}): TaxEntry => ({
    bookingDate, amountMinor, bookingStatus: 'BOOKED', creditDebit: 'DBIT', accountIban: 'CH93', currency: 'CHF', receipts: 0, ...extra,
});

const ENTRIES = [
    entry('2026-03-01', 5000n),
    entry('2025-12-31', 99900n),
    entry('2026-04-01', 99900n, { bookingStatus: 'PENDING' }),
    entry('2026-01-02', 2010n, { accountIban: 'CH11', currency: 'EUR' }),
    entry('2026-03-25', 700000n, { creditDebit: 'CRDT' }),
    entry('2026-12-31', 8005n, { receipts: 2 }),
    entry('2026-01-01', 100n, { accountIban: 'CH11' }),
];

test('totals per account and currency, with the payments that have no receipt', () => {
    const { totals } = taxYearTotalsWithCobol(ENTRIES, 2026);
    assert.deepEqual(totals.missing, [0, 3, 6]);
    assert.deepEqual(totals.rows, [
        { currency: 'CHF', accountIban: 'CH11', entries: 1, inMinor: 0n, outMinor: 100n, missing: 1, missingMinor: 100n },
        { currency: 'CHF', accountIban: 'CH93', entries: 3, inMinor: 700000n, outMinor: 13005n, missing: 1, missingMinor: 5000n },
        { currency: 'CHF', accountIban: null, entries: 4, inMinor: 700000n, outMinor: 13105n, missing: 2, missingMinor: 5100n },
        { currency: 'EUR', accountIban: 'CH11', entries: 1, inMinor: 0n, outMinor: 2010n, missing: 1, missingMinor: 2010n },
        { currency: 'EUR', accountIban: null, entries: 1, inMinor: 0n, outMinor: 2010n, missing: 1, missingMinor: 2010n },
    ]);
});

test('a year without entries has no totals', () => {
    assert.deepEqual(taxYearTotalsWithCobol(ENTRIES, 2020).totals, { missing: [], rows: [] });
    assert.deepEqual(taxYearTotalsWithCobol([], 2026).totals, { missing: [], rows: [] });
});

test('COBOL and TypeScript agree on 3,000 entries', { skip: !compiled && 'tax_year is not compiled' }, () => {
    const many = Array.from({ length: 3000 }, (_, i) =>
        entry(new Date(Date.UTC(2025, 6, 1) + ((i * 7919) % 900) * 86_400_000).toISOString().slice(0, 10), BigInt((i * 104729) % 1_000_000), {
            bookingStatus: i % 11 === 0 ? 'PENDING' : 'BOOKED',
            creditDebit: i % 3 === 0 ? 'CRDT' : 'DBIT',
            accountIban: `CH${10 + (i % 4)}`,
            currency: (['CHF', 'EUR', 'USD'] as const)[i % 3],
            receipts: i % 5 === 0 ? 1 : 0,
        }),
    );
    assert.deepEqual(taxYearTotalsWithCobol(many, 2026), { totals: taxYearTotals(many, 2026), engine: 'gnucobol' });
});
