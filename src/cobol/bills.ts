import { spawnSync } from 'node:child_process';
import { type OpenBill, type OpenBills, openBills } from '../bills/due.ts';
import { formatMinor, parseDecimalToMinor } from '../domain/money.ts';
import type { Currency } from '../domain/types.ts';
import { type CobolEngine, resolveBinary } from './client.ts';

function runOpenBills(bills: readonly OpenBill[], today: string): OpenBills | null {
    const bin = bills.length > 0 ? resolveBinary('open_bills') : null;
    if (!bin) return null;
    const lines = bills.map((b) => ['BILL', b.no, b.currency, formatMinor(b.amountMinor), b.dueDate ?? ''].join('|'));
    const res = spawnSync(bin, [], { input: `TODAY|${today}\n${lines.join('\n')}\n`, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    if (res.error !== undefined || res.status !== 0) return null;

    const result: OpenBills = { daysLeft: new Map(), totals: [] };
    let complete = false;
    for (const line of res.stdout.split(/\r?\n/)) {
        const [kind, ...v] = line.trim().split('|');
        if (kind === 'DUE') result.daysLeft.set(Number(v[0]), Number(v[1]));
        else if (kind === 'NODATE') result.daysLeft.set(Number(v[0]), null);
        else if (kind === 'TOTAL') {
            result.totals.push({ currency: v[0] as Currency, bills: Number(v[1]), amountMinor: parseDecimalToMinor(v[2]), overdue: Number(v[3]), overdueMinor: parseDecimalToMinor(v[4]) });
        } else if (kind === 'END') complete = Number(v[0]) === bills.length;
    }
    return complete && result.daysLeft.size === bills.length ? result : null;
}

/** Days left for each open bill, and what is open and overdue per currency. */
export function openBillsWithCobol(bills: readonly OpenBill[], today: string): OpenBills & { engine: CobolEngine } {
    const result = runOpenBills(bills, today);
    return result ? { ...result, engine: 'gnucobol' } : { ...openBills(bills, today), engine: 'ts-fallback' };
}
