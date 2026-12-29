export interface BalanceRow {
    /** Signed, fees included. */
    amountMinor: bigint;
    /** The balance the bank shows after this entry. */
    balanceMinor: bigint;
}

export interface RunningBalance {
    openingMinor: bigint;
    closingMinor: bigint;
    /** The first row (from 1) whose balance does not follow from the row before, or null. */
    firstBreak: number | null;
}

/** TypeScript version of running_balance.cbl. */
export function runningBalance(rows: readonly BalanceRow[]): RunningBalance {
    if (rows.length === 0) return { openingMinor: 0n, closingMinor: 0n, firstBreak: null };
    const broken = rows.findIndex((row, i) => i > 0 && rows[i - 1].balanceMinor + row.amountMinor !== row.balanceMinor);
    return {
        openingMinor: rows[0].balanceMinor - rows[0].amountMinor,
        closingMinor: rows[rows.length - 1].balanceMinor,
        firstBreak: broken < 0 ? null : broken + 1,
    };
}
