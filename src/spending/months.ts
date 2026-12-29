import { monthTotalsWithCobol } from '../cobol/spending.ts';
import type { NormalizedTransaction } from '../domain/types.ts';
import { type SpendingCategory, spendingCategory } from './categories.ts';
import type { CategoryTotal, MonthTotal } from './totals.ts';

const COMPARED_MONTHS = 3;

export interface Payment {
    date: string;
    name: string;
    amountMinor: bigint;
}

export interface SpendingMonth extends Omit<MonthTotal, 'categories'> {
    /** Entries between own accounts, which are neither income nor spending. */
    transfers: number;
    /** Largest first. The average is of the up to three months before, or null for the first month. */
    categories: Array<CategoryTotal & { averageMinor: bigint | null; payments: Payment[] }>;
}

const plainIban = (iban: string) => iban.replace(/\s/g, '').toUpperCase();

export function spendingByMonth(transactions: readonly NormalizedTransaction[], ownIbans: readonly string[]): SpendingMonth[] {
    const own = new Set(ownIbans.map(plainIban));
    const transfers = new Map<string, number>();
    const payments = new Map<string, Payment[]>();
    const entries = [];
    for (const tx of transactions) {
        if (tx.bookingStatus !== 'BOOKED') continue;
        const month = tx.bookingDate.slice(0, 7);
        const key = `${tx.currency}|${month}`;
        if (tx.counterpartyIban && own.has(plainIban(tx.counterpartyIban))) {
            transfers.set(key, (transfers.get(key) ?? 0) + 1);
            continue;
        }
        const category = spendingCategory(tx.counterpartyName, tx.remittanceInfo);
        entries.push({ month, creditDebit: tx.creditDebit, currency: tx.currency, category, amountMinor: tx.amountMinor });
        if (tx.creditDebit === 'DBIT') {
            const list = payments.get(`${key}|${category}`) ?? [];
            list.push({ date: tx.bookingDate, name: tx.counterpartyName ?? tx.remittanceInfo ?? '', amountMinor: tx.amountMinor });
            payments.set(`${key}|${category}`, list);
        }
    }

    const { totals } = monthTotalsWithCobol(entries);
    return totals.map((total, i) => {
        // Only months with entries. One without a statement is unknown, not free of spending.
        const before = totals.slice(i + 1).filter((t) => t.currency === total.currency).slice(0, COMPARED_MONTHS);
        const outIn = (t: MonthTotal, category: SpendingCategory) => t.categories.find((c) => c.category === category)?.outMinor ?? 0n;
        const names = new Set([total, ...before].flatMap((t) => t.categories.map((c) => c.category)));
        const key = `${total.currency}|${total.month}`;
        const categories = Array.from(names, (category) => ({
            category,
            entries: total.categories.find((c) => c.category === category)?.entries ?? 0,
            outMinor: outIn(total, category),
            averageMinor: before.length > 0 ? before.reduce((sum, t) => sum + outIn(t, category), 0n) / BigInt(before.length) : null,
            payments: (payments.get(`${key}|${category}`) ?? []).sort((a, b) => (a.amountMinor < b.amountMinor ? 1 : a.amountMinor > b.amountMinor ? -1 : 0)),
        }));
        categories.sort((a, b) => (a.outMinor < b.outMinor ? 1 : a.outMinor > b.outMinor ? -1 : a.category < b.category ? -1 : 1));
        return { ...total, transfers: transfers.get(key) ?? 0, categories };
    });
}
