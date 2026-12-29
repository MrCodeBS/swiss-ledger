import { monthTotalsWithCobol } from '../cobol/spending.ts';
import { isRevolutAccount } from '../connectors/revolut-parser.ts';
import type { NormalizedTransaction } from '../domain/types.ts';
import { type CardStatement, chargesOnce, paidStatements } from '../running-costs/card-statement.ts';
import { type SpendingCategory, spendingCategory } from './categories.ts';
import type { CategoryTotal, MonthTotal, SpendingEntry } from './totals.ts';

const COMPARED_MONTHS = 3;

export interface Payment {
    date: string;
    name: string;
    amountMinor: bigint;
    /** Listed on a card statement. */
    card: boolean;
}

export interface SpendingMonth extends Omit<MonthTotal, 'categories'> {
    /** Entries between own accounts, which are neither income nor spending. */
    transfers: number;
    /** Payments of card bills whose charges are counted instead. */
    cardBills: number;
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

/** A card statement that starts on the 24th covers only the end of that month. */
const LAST_START_DAY = '03';

export function spendingByMonth(transactions: readonly NormalizedTransaction[], ownIbans: readonly string[], documents: readonly CardStatement[] = []): SpendingMonth[] {
    const charges = chargesOnce(documents);
    const isPaidStatement = paidStatements(documents);
    const between = ownTransfers(transactions, ownIbans);
    const transfers = new Map<string, number>();
    const cardBills = new Map<string, number>();
    const payments = new Map<string, Payment[]>();
    const entries: SpendingEntry[] = [];
    const addPayment = (key: string, category: SpendingCategory, payment: Payment) => {
        payments.set(`${key}|${category}`, [...(payments.get(`${key}|${category}`) ?? []), payment]);
    };
    for (const { date, name, currency, amountMinor } of charges) {
        const month = date.slice(0, 7);
        const category = spendingCategory(name, null);
        entries.push({ month, creditDebit: 'DBIT', currency, category, amountMinor });
        addPayment(`${currency}|${month}`, category, { date, name, amountMinor, card: true });
    }
    for (const tx of transactions) {
        if (tx.bookingStatus !== 'BOOKED') continue;
        const month = tx.bookingDate.slice(0, 7);
        const key = `${tx.currency}|${month}`;
        if (between.has(tx)) {
            transfers.set(key, (transfers.get(key) ?? 0) + 1);
            continue;
        }
        const category = spendingCategory(tx.counterpartyName, tx.remittanceInfo);
        if (category === 'CARD' && tx.creditDebit === 'DBIT' && isPaidStatement({ date: tx.bookingDate, amountMinor: tx.amountMinor })) {
            cardBills.set(key, (cardBills.get(key) ?? 0) + 1);
            continue;
        }
        entries.push({ month, creditDebit: tx.creditDebit, currency: tx.currency, category, amountMinor: tx.amountMinor });
        if (tx.creditDebit === 'DBIT') {
            addPayment(key, category, { date: tx.bookingDate, name: tx.counterpartyName ?? tx.remittanceInfo ?? '', amountMinor: tx.amountMinor, card: false });
        }
    }

    const { totals } = monthTotalsWithCobol(entries);
    /** Months with card charges are only compared with months whose card charges are known in full. */
    const comparable = (month: string, other: MonthTotal) => {
        const first = charges.reduce((earliest, c) => (c.currency === other.currency && (!earliest || c.date < earliest) ? c.date : earliest), '');
        if (!first || month < first.slice(0, 7)) return true;
        return first.slice(8) <= LAST_START_DAY ? other.month >= first.slice(0, 7) : other.month > first.slice(0, 7);
    };
    return totals.map((total, i) => {
        // Only months with entries. One without a statement is unknown, not free of spending.
        const before = totals.slice(i + 1).filter((t) => t.currency === total.currency && comparable(total.month, t)).slice(0, COMPARED_MONTHS);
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
        return { ...total, transfers: transfers.get(key) ?? 0, cardBills: cardBills.get(key) ?? 0, categories };
    });
}
