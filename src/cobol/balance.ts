import { spawnSync } from 'node:child_process';
import { formatMinor, parseDecimalToMinor } from '../domain/money.ts';
import { type BalanceRow, type RunningBalance, runningBalance } from '../domain/running-balance.ts';
import { type CobolEngine, resolveBinary } from './client.ts';

function runBalanceCheck(rows: readonly BalanceRow[]): RunningBalance | null {
    const bin = rows.length > 0 ? resolveBinary('running_balance') : null;
    if (!bin) return null;
    const lines = rows.map((r) => `ROW|${formatMinor(r.amountMinor)}|${formatMinor(r.balanceMinor)}`);
    const res = spawnSync(bin, [], { input: `${lines.join('\n')}\n`, encoding: 'utf8', timeout: 30_000 });
    if (res.error !== undefined || res.status !== 0) return null;
    const out = new Map(res.stdout.split(/\r?\n/).map((line) => line.trim().split('|') as [string, string]));
    const opening = out.get('OPENING');
    const closing = out.get('CLOSING');
    if (!opening || !closing || Number(out.get('END')) !== rows.length) return null;
    const firstBreak = out.get('BREAK');
    return { openingMinor: parseDecimalToMinor(opening), closingMinor: parseDecimalToMinor(closing), firstBreak: firstBreak ? Number(firstBreak) : null };
}

/** Checks that every balance follows from the one before. */
export function checkRunningBalance(rows: readonly BalanceRow[]): RunningBalance & { engine: CobolEngine } {
    const result = runBalanceCheck(rows);
    return result ? { ...result, engine: 'gnucobol' } : { ...runningBalance(rows), engine: 'ts-fallback' };
}
