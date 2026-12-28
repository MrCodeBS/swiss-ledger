import { spawnSync } from 'node:child_process';
import { formatMinor, parseDecimalToMinor } from '../domain/money.ts';
import type { Currency } from '../domain/types.ts';
import { type TaxEntry, type TaxTotalRow, type TaxYearTotals, taxYearTotals } from '../export/tax-totals.ts';
import { type CobolEngine, resolveBinary } from './client.ts';

function parseRow(currency: string, accountIban: string | null, values: readonly string[]): TaxTotalRow {
    const [entries, moneyIn, moneyOut, missing, missingAmount] = values;
    return {
        currency: currency as Currency,
        accountIban,
        entries: Number(entries),
        inMinor: parseDecimalToMinor(moneyIn),
        outMinor: parseDecimalToMinor(moneyOut),
        missing: Number(missing),
        missingMinor: parseDecimalToMinor(missingAmount),
    };
}

function runTaxYear(entries: readonly TaxEntry[], year: number): TaxYearTotals | null {
    const bin = resolveBinary('tax_year');
    if (!bin) return null;
    const lines = entries.map((e, i) =>
        ['TX', i, e.bookingDate, e.bookingStatus, e.creditDebit, e.accountIban, e.currency, formatMinor(e.amountMinor), e.receipts].join('|'),
    );
    const res = spawnSync(bin, [], {
        input: `YEAR|${year}\n${lines.join('\n')}\n`,
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
    });
    if (res.error !== undefined || res.status !== 0) return null;

    const totals: TaxYearTotals = { missing: [], rows: [] };
    let complete = false;
    for (const line of res.stdout.split(/\r?\n/)) {
        const [kind, ...values] = line.trim().split('|');
        if (kind === 'MISSING') totals.missing.push(Number(values[0]));
        else if (kind === 'ACCOUNT') totals.rows.push(parseRow(values[0], values[1], values.slice(2)));
        else if (kind === 'CURRENCY') totals.rows.push(parseRow(values[0], null, values.slice(1)));
        else if (kind === 'END') complete = true;
    }
    totals.missing.sort((a, b) => a - b);
    return complete ? totals : null;
}

/** Totals of the booked entries in one year, and which payments have no receipt. */
export function taxYearTotalsWithCobol(entries: readonly TaxEntry[], year: number): { totals: TaxYearTotals; engine: CobolEngine } {
    const totals = runTaxYear(entries, year);
    return totals ? { totals, engine: 'gnucobol' } : { totals: taxYearTotals(entries, year), engine: 'ts-fallback' };
}
