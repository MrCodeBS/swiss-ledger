import { spawnSync } from 'node:child_process';
import { formatMinor, parseDecimalToMinor } from '../domain/money.ts';
import type { Currency } from '../domain/types.ts';
import type { SpendingCategory } from '../spending/categories.ts';
import { type CategoryTotal, type MonthTotal, monthTotals, type SpendingEntry } from '../spending/totals.ts';
import { type CobolEngine, resolveBinary } from './client.ts';

function runSpendMonth(entries: readonly SpendingEntry[]): MonthTotal[] | null {
    const bin = entries.length > 0 ? resolveBinary('spend_month') : null;
    if (!bin) return null;
    const lines = entries.map((e) => ['TX', e.month, e.creditDebit, e.currency, e.category, formatMinor(e.amountMinor)].join('|'));
    const res = spawnSync(bin, [], { input: `${lines.join('\n')}\n`, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    if (res.error !== undefined || res.status !== 0) return null;

    const totals: MonthTotal[] = [];
    let categories: CategoryTotal[] = [];
    let complete = false;
    for (const line of res.stdout.split(/\r?\n/)) {
        const [kind, ...v] = line.trim().split('|');
        if (kind === 'CATEGORY') {
            categories.push({ category: v[2] as SpendingCategory, entries: Number(v[3]), outMinor: parseDecimalToMinor(v[4]) });
        } else if (kind === 'MONTH') {
            // The categories of a month are written before its total.
            totals.push({ currency: v[0] as Currency, month: v[1], inMinor: parseDecimalToMinor(v[2]), outMinor: parseDecimalToMinor(v[3]), categories });
            categories = [];
        } else if (kind === 'END') {
            complete = Number(v[0]) === entries.length;
        }
    }
    return complete ? totals : null;
}

/** Money in and out per month, and what it was spent on. */
export function monthTotalsWithCobol(entries: readonly SpendingEntry[]): { totals: MonthTotal[]; engine: CobolEngine } {
    const totals = runSpendMonth(entries);
    return totals ? { totals, engine: 'gnucobol' } : { totals: monthTotals(entries), engine: 'ts-fallback' };
}
