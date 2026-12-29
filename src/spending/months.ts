import { monthTotalsWithCobol } from '../cobol/spending.ts';
import { isRevolutAccount } from '../connectors/revolut-parser.ts';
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

const MAX_TRANSFER_DAYS = 5;
const NAMES_REVOLUT = /^revolut\b/i;

/** "MUSTER HANS" and "Hans Muster" are the same person. */
const nameKey = (name: string) => name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}\d]+/u).filter(Boolean).sort().join(' ');
const daysBetween = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
const partner = (tx: NormalizedTransaction) => tx.counterpartyName ?? tx.remittanceInfo ?? '';

/**
 * Revolut names the sender but no account number. An entry there and one at
 * another bank belong together if the amount fits and both name the same
 * person, or the other bank names Revolut.
 */
function revolutTransfers(transactions: readonly NormalizedTransaction[]): Set<NormalizedTransaction> {
    const found = new Set<NormalizedTransaction>();
    const elsewhere = new Map<string, NormalizedTransaction[]>();
    const key = (tx: NormalizedTransaction, direction: string) => `${tx.currency}|${tx.amountMinor}|${direction}`;
    const booked = transactions.filter((tx) => tx.bookingStatus === 'BOOKED');
    for (const tx of booked) {
        if (tx.bankId === 'revolut') continue;
        elsewhere.set(key(tx, tx.creditDebit), [...(elsewhere.get(key(tx, tx.creditDebit)) ?? []), tx]);
        if (NAMES_REVOLUT.test(partner(tx))) found.add(tx);
    }
    const used = new Set<NormalizedTransaction>();
    for (const tx of booked) {
        if (tx.bankId !== 'revolut' || tx.counterpartyIban || !tx.counterpartyName) continue;
        const other = (elsewhere.get(key(tx, tx.creditDebit === 'CRDT' ? 'DBIT' : 'CRDT')) ?? []).find(
            (o) => !used.has(o) && daysBetween(o.bookingDate, tx.bookingDate) <= MAX_TRANSFER_DAYS
                && (NAMES_REVOLUT.test(partner(o)) || nameKey(partner(o)) === nameKey(partner(tx))),
        );
        if (!other) continue;
        used.add(other);
        found.add(other).add(tx);
    }
    return found;
}

/** Entries between own accounts. */
export function ownTransfers(transactions: readonly NormalizedTransaction[], ownIbans: readonly string[]): Set<NormalizedTransaction> {
    const own = new Set(ownIbans.map(plainIban));
    const found = ownIbans.some(isRevolutAccount) ? revolutTransfers(transactions) : new Set<NormalizedTransaction>();
    for (const tx of transactions) {
        if (tx.counterpartyIban && (own.has(plainIban(tx.counterpartyIban)) || isRevolutAccount(tx.counterpartyIban))) found.add(tx);
    }
    return found;
}

export function spendingByMonth(transactions: readonly NormalizedTransaction[], ownIbans: readonly string[]): SpendingMonth[] {
    const between = ownTransfers(transactions, ownIbans);
    const transfers = new Map<string, number>();
    const payments = new Map<string, Payment[]>();
    const entries = [];
    for (const tx of transactions) {
        if (tx.bookingStatus !== 'BOOKED') continue;
        const month = tx.bookingDate.slice(0, 7);
        const key = `${tx.currency}|${month}`;
        if (between.has(tx)) {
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
