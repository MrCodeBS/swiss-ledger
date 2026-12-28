import type { Currency, NormalizedTransaction } from '../domain/types.ts';

export type TaxEntry = Pick<
    NormalizedTransaction,
    'bookingDate' | 'bookingStatus' | 'creditDebit' | 'accountIban' | 'currency' | 'amountMinor'
> & { receipts: number };

export interface TaxTotalRow {
    currency: Currency;
    /** Null for the total of all accounts in this currency. */
    accountIban: string | null;
    entries: number;
    inMinor: bigint;
    outMinor: bigint;
    missing: number;
    missingMinor: bigint;
}

export interface TaxYearTotals {
    /** Positions of the payments without a receipt. */
    missing: number[];
    rows: TaxTotalRow[];
}

/** TypeScript version of tax_year.cbl. */
export function taxYearTotals(entries: readonly TaxEntry[], year: number): TaxYearTotals {
    const missing: number[] = [];
    const byKey = new Map<string, TaxTotalRow>();
    const add = (currency: Currency, accountIban: string | null, e: TaxEntry, isMissing: boolean) => {
        // "~" sorts after every IBAN, so the currency total follows its accounts.
        const key = `${currency}|${accountIban ?? '~'}`;
        const row = byKey.get(key) ?? { currency, accountIban, entries: 0, inMinor: 0n, outMinor: 0n, missing: 0, missingMinor: 0n };
        row.entries += 1;
        if (e.creditDebit === 'CRDT') row.inMinor += e.amountMinor;
        else row.outMinor += e.amountMinor;
        if (isMissing) {
            row.missing += 1;
            row.missingMinor += e.amountMinor;
        }
        byKey.set(key, row);
    };

    entries.forEach((e, i) => {
        if (e.bookingStatus !== 'BOOKED' || !e.bookingDate.startsWith(`${year}-`)) return;
        const isMissing = e.creditDebit === 'DBIT' && e.receipts === 0;
        if (isMissing) missing.push(i);
        add(e.currency, e.accountIban, e, isMissing);
        add(e.currency, null, e, isMissing);
    });

    const rows = Array.from(byKey).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, row]) => row);
    return { missing, rows };
}
