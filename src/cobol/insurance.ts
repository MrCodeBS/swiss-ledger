import { spawnSync } from 'node:child_process';
import { formatMinor, parseDecimalToMinor } from '../domain/money.ts';
import type { Currency } from '../domain/types.ts';
import { type InsurancePolicy, lastDayOfNotice, lastWorkdayOfNotice, type YearlyPremium, yearlyPremiums } from '../insurance/policy.ts';
import { type CobolEngine, resolveBinary } from './client.ts';

/** Returns the output lines, or null when the program is missing or refused the input. */
function runInsuranceCalc(lines: readonly string[]): string[][] | null {
    const bin = resolveBinary('insurance_calc');
    if (!bin) return null;
    const res = spawnSync(bin, [], { input: `${lines.join('\n')}\n`, encoding: 'utf8', timeout: 10_000 });
    if (res.error !== undefined || res.status !== 0) return null;
    return res.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.trim().split('|'));
}

/** What all policies cost in a year, one total per currency. */
export function yearlyPremiumsWithCobol(policies: readonly InsurancePolicy[]): { totals: YearlyPremium[]; engine: CobolEngine } {
    const lines = policies.flatMap((p) =>
        p.premiumMinor === null || p.premiumPeriod === null
            ? []
            : [`PREMIUM|${p.currency}|${p.premiumPeriod}|${formatMinor(p.premiumMinor)}`],
    );
    const output = lines.length > 0 ? runInsuranceCalc(lines) : null;
    if (output && output.length > 0 && output.every(([kind]) => kind === 'YEARLY')) {
        const totals = output.map(([, currency, amount]) => ({ currency: currency as Currency, amountMinor: parseDecimalToMinor(amount) }));
        return { totals, engine: 'gnucobol' };
    }
    return { totals: yearlyPremiums(policies), engine: 'ts-fallback' };
}

/** The last day a cancellation may reach the insurer. */
export function lastDayOfNoticeWithCobol(endDate: string, months: number): { cancelBy: string; engine: CobolEngine } {
    const line = runInsuranceCalc([`NOTICE|${endDate}|${months}`])?.[0];
    if (line?.[0] === 'CANCEL_BY') return { cancelBy: line[1], engine: 'gnucobol' };
    return { cancelBy: lastDayOfNotice(endDate, months), engine: 'ts-fallback' };
}

/** The same, but never on a weekend. */
export function lastWorkdayOfNoticeWithCobol(endDate: string, months: number): { cancelBy: string; engine: CobolEngine } {
    const line = runInsuranceCalc([`WORKDAY|${endDate}|${months}`])?.[0];
    if (line?.[0] === 'CANCEL_BY') return { cancelBy: line[1], engine: 'gnucobol' };
    return { cancelBy: lastWorkdayOfNotice(endDate, months), engine: 'ts-fallback' };
}
