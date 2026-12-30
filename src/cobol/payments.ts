import { spawnSync } from 'node:child_process';
import { formatMinor, parseDecimalToMinor } from '../domain/money.ts';
import type { Currency } from '../domain/types.ts';
import { checkPayments, type CheckProblem, type PaymentCheck, type PaymentToCheck } from '../payments/check.ts';
import { type CobolEngine, resolveBinary } from './client.ts';

/** Anything else would move the columns, and is wrong in an IBAN or a reference anyway. */
const field = (text: string | null) => (text ?? '').replace(/[^A-Z0-9]/g, '?');

function runPaymentCheck(payments: readonly PaymentToCheck[], today: string): PaymentCheck | null {
    const bin = payments.length > 0 ? resolveBinary('payment_check') : null;
    if (!bin) return null;
    const lines = payments.map((p) => ['PAY', p.no, p.currency, formatMinor(p.amountMinor), field(p.iban), p.referenceType, field(p.reference), p.dueDate ?? ''].join('|'));
    const res = spawnSync(bin, [], { input: `TODAY|${today}\n${lines.join('\n')}\n`, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    if (res.error !== undefined || res.status !== 0) return null;

    const result: PaymentCheck = { payOn: new Map(), problems: new Map(), totals: [], count: -1, sumMinor: 0n };
    for (const line of res.stdout.split(/\r?\n/)) {
        const [kind, ...v] = line.trim().split('|');
        if (kind === 'OK') result.payOn.set(Number(v[0]), v[1]);
        else if (kind === 'BAD') result.problems.set(Number(v[0]), v[1] as CheckProblem);
        else if (kind === 'TOTAL') result.totals.push({ currency: v[0] as Currency, payments: Number(v[1]), amountMinor: parseDecimalToMinor(v[2]) });
        else if (kind === 'END') {
            result.count = Number(v[0]);
            result.sumMinor = parseDecimalToMinor(v[1]);
        }
    }
    const complete = result.count === result.payOn.size && result.payOn.size + result.problems.size === payments.length;
    return complete ? result : null;
}

/** Which payments can go into a payment file, on which day, and their control totals. */
export function checkPaymentsWithCobol(payments: readonly PaymentToCheck[], today: string): PaymentCheck & { engine: CobolEngine } {
    const result = runPaymentCheck(payments, today);
    return result ? { ...result, engine: 'gnucobol' } : { ...checkPayments(payments, today), engine: 'ts-fallback' };
}
