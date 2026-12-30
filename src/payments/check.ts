import { validateQrrReference } from '../domain/qr-mod10.ts';
import { isSwissIban, isQrIban, validateCreditorReference } from '../domain/swiss-validators.ts';
import type { Currency } from '../domain/types.ts';

export type ReferenceType = 'QRR' | 'SCOR' | 'NON';

export interface PaymentToCheck {
    no: number;
    currency: Currency;
    amountMinor: bigint;
    iban: string;
    referenceType: ReferenceType;
    reference: string | null;
    /** Null pays today. */
    dueDate: string | null;
}

export type CheckProblem = 'CURRENCY' | 'AMOUNT' | 'IBAN' | 'NEEDS_QRR' | 'NEEDS_QR_IBAN' | 'REFERENCE' | 'DUPLICATE';

export interface PaymentCheck {
    /** The day to pay, for every payment without a problem. */
    payOn: Map<number, string>;
    problems: Map<number, CheckProblem>;
    totals: Array<{ currency: Currency; payments: number; amountMinor: bigint }>;
    count: number;
    /** Over all currencies, as the banks want it. */
    sumMinor: bigint;
}

/** The limit in the Swiss Payment Standards. */
const MAX_AMOUNT_MINOR = 999_999_999_999n;
const CURRENCIES: Currency[] = ['CHF', 'EUR'];

function dayNumber(isoDate: string): Date {
    const date = new Date(`${isoDate}T00:00:00Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== isoDate) throw new Error(`Invalid date: ${isoDate}`);
    return date;
}

/** Banks move a payment on a weekend to Monday, which would be too late. */
function dayToPay(dueDate: string | null, today: string): string {
    if (dueDate === null) return today;
    const date = dayNumber(dueDate);
    const daysSinceFriday = { 6: 1, 0: 2 }[date.getUTCDay()] ?? 0;
    date.setUTCDate(date.getUTCDate() - daysSinceFriday);
    const day = date.toISOString().slice(0, 10);
    return day < today ? today : day;
}

function findProblem(p: PaymentToCheck): CheckProblem | null {
    if (!CURRENCIES.includes(p.currency)) return 'CURRENCY';
    if (p.amountMinor < 1n || p.amountMinor > MAX_AMOUNT_MINOR) return 'AMOUNT';
    if (!isSwissIban(p.iban)) return 'IBAN';
    if (isQrIban(p.iban) && p.referenceType !== 'QRR') return 'NEEDS_QRR';
    if (p.referenceType === 'QRR') {
        if (!isQrIban(p.iban)) return 'NEEDS_QR_IBAN';
        if (!validateQrrReference(p.reference ?? '').valid) return 'REFERENCE';
    }
    if (p.referenceType === 'SCOR' && !validateCreditorReference(p.reference ?? '')) return 'REFERENCE';
    return null;
}

/** The same rules as payment_check.cbl, for computers without COBOL. */
export function checkPayments(payments: readonly PaymentToCheck[], today: string): PaymentCheck {
    dayNumber(today);
    const result: PaymentCheck = { payOn: new Map(), problems: new Map(), totals: [], count: 0, sumMinor: 0n };
    const seen = new Set<string>();
    const totals = CURRENCIES.map((currency) => ({ currency, payments: 0, amountMinor: 0n }));
    for (const p of payments) {
        const day = dayToPay(p.dueDate, today);
        const key = [p.currency, p.iban, p.reference, p.amountMinor].join('|');
        const problem = findProblem(p) ?? (p.referenceType !== 'NON' && seen.has(key) ? 'DUPLICATE' : null);
        if (problem) {
            result.problems.set(p.no, problem);
            continue;
        }
        if (p.referenceType !== 'NON') seen.add(key);
        result.payOn.set(p.no, day);
        result.count += 1;
        result.sumMinor += p.amountMinor;
        for (const total of totals) {
            if (total.currency !== p.currency) continue;
            total.payments += 1;
            total.amountMinor += p.amountMinor;
        }
    }
    result.totals = totals.filter((t) => t.payments > 0);
    return result;
}
