import { isValidIsoDate } from '../dms/classifier.ts';
import type { Currency } from '../domain/types.ts';

export interface OpenBill {
    no: number;
    currency: Currency;
    amountMinor: bigint;
    dueDate: string | null;
}

export interface OpenTotal {
    currency: Currency;
    bills: number;
    amountMinor: bigint;
    overdue: number;
    overdueMinor: bigint;
}

export interface OpenBills {
    /** Negative when overdue, null without a due date. */
    daysLeft: Map<number, number | null>;
    totals: OpenTotal[];
}

const CURRENCIES: readonly Currency[] = ['CHF', 'EUR', 'USD'];

/** TypeScript version of open_bills.cbl. */
export function openBills(bills: readonly OpenBill[], today: string): OpenBills {
    for (const date of [today, ...bills.flatMap((b) => b.dueDate ?? [])]) {
        if (!isValidIsoDate(date)) throw new Error(`Invalid date: ${date}`);
    }
    const daysLeft = new Map(bills.map((b) => [b.no, b.dueDate === null ? null : (Date.parse(b.dueDate) - Date.parse(today)) / 86_400_000]));
    const totals = CURRENCIES.flatMap((currency) => {
        const open = bills.filter((b) => b.currency === currency);
        const late = open.filter((b) => (daysLeft.get(b.no) ?? 0) < 0);
        const sum = (list: readonly OpenBill[]) => list.reduce((total, b) => total + b.amountMinor, 0n);
        return open.length === 0 ? [] : [{ currency, bills: open.length, amountMinor: sum(open), overdue: late.length, overdueMinor: sum(late) }];
    });
    return { daysLeft, totals };
}
