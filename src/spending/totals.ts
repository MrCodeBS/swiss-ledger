import type { CreditDebit, Currency } from '../domain/types.ts';
import type { SpendingCategory } from './categories.ts';

export interface SpendingEntry {
    /** YYYY-MM */
    month: string;
    creditDebit: CreditDebit;
    currency: Currency;
    category: SpendingCategory;
    amountMinor: bigint;
}

export interface CategoryTotal {
    category: SpendingCategory;
    entries: number;
    outMinor: bigint;
}

export interface MonthTotal {
    currency: Currency;
    month: string;
    inMinor: bigint;
    outMinor: bigint;
    categories: CategoryTotal[];
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** TypeScript version of spend_month.cbl: by currency, newest month first. */
export function monthTotals(entries: readonly SpendingEntry[]): MonthTotal[] {
    const months = new Map<string, MonthTotal>();
    for (const { currency, month, category, creditDebit, amountMinor } of entries) {
        const key = `${currency}|${month}`;
        const total = months.get(key) ?? { currency, month, inMinor: 0n, outMinor: 0n, categories: [] };
        months.set(key, total);
        if (creditDebit === 'CRDT') {
            total.inMinor += amountMinor;
            continue;
        }
        total.outMinor += amountMinor;
        let row = total.categories.find((c) => c.category === category);
        if (!row) total.categories.push((row = { category, entries: 0, outMinor: 0n }));
        row.entries += 1;
        row.outMinor += amountMinor;
    }
    for (const total of months.values()) total.categories.sort((a, b) => compare(a.category, b.category));
    return Array.from(months.values()).sort((a, b) => compare(a.currency, b.currency) || compare(b.month, a.month));
}
