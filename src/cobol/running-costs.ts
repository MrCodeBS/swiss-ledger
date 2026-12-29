import { spawnSync } from 'node:child_process';
import { formatMinor, parseDecimalToMinor } from '../domain/money.ts';
import type { Currency } from '../domain/types.ts';
import { type CostTotal, type FixedCost, type Interval, type PaymentSeries, type RegularCost, regularCosts, totalCosts } from '../running-costs/regular.ts';
import { type CobolEngine, resolveBinary } from './client.ts';

/** The output lines without the last, or null when the program is missing or refused the input. */
function runRunningCosts(lines: readonly string[]): string[][] | null {
    const bin = lines.length > 0 ? resolveBinary('running_costs') : null;
    if (!bin) return null;
    const res = spawnSync(bin, [], { input: `${lines.join('\n')}\n`, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    if (res.error !== undefined || res.status !== 0) return null;
    const output = res.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.trim().split('|'));
    const end = output.pop();
    return end?.[0] === 'END' && Number(end[1]) === lines.length ? output : null;
}

/** For each series, what it costs at regular times, or null. */
export function regularCostsWithCobol(series: readonly PaymentSeries[], asOf: string): { costs: Array<RegularCost | null>; engine: CobolEngine } {
    const payments = series.flatMap((s, i) => s.map((p) => `PAY|${i + 1}|${p.date}|${formatMinor(p.amountMinor)}`));
    const output = payments.length > 0 ? runRunningCosts([`ASOF|${asOf}`, ...payments]) : null;
    if (!output) return { costs: regularCosts(series, asOf), engine: 'ts-fallback' };
    const costs: Array<RegularCost | null> = series.map(() => null);
    for (const [, no, interval, varies, amount, yearly] of output) {
        costs[Number(no) - 1] = { interval: interval as Interval, varies: varies === 'Y', amountMinor: parseDecimalToMinor(amount), yearlyMinor: parseDecimalToMinor(yearly) };
    }
    return { costs, engine: 'gnucobol' };
}

/** What all of them cost per month and year, for each currency. */
export function totalCostsWithCobol(costs: readonly FixedCost[]): { totals: CostTotal[]; engine: CobolEngine } {
    const output = runRunningCosts(costs.map((c) => `FIXED|${c.currency}|${c.interval}|${formatMinor(c.amountMinor)}`));
    if (!output) return { totals: totalCosts(costs), engine: 'ts-fallback' };
    const totals = output.map(([, currency, monthly, yearly]) => ({ currency: currency as Currency, monthlyMinor: parseDecimalToMinor(monthly), yearlyMinor: parseDecimalToMinor(yearly) }));
    return { totals, engine: 'gnucobol' };
}
