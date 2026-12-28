import type { NormalizedTransaction, ReconciledPair, ReconciliationReport } from '../domain/types.ts';

function dayDiff(dateA: string, dateB: string): number {
    if (!dateA || !dateB) {
        return Number.POSITIVE_INFINITY;
    }
    const msA = Date.parse(`${dateA}T00:00:00Z`);
    const msB = Date.parse(`${dateB}T00:00:00Z`);
    if (Number.isNaN(msA) || Number.isNaN(msB)) {
        return Number.POSITIVE_INFINITY;
    }
    return Math.abs(msA - msB) / 86_400_000;
}

/**
 * Matches near-real-time PENDING IMAP alert entries against authoritative BOOKED
 * CAMT.053 entries by bank, currency, direction, exact minor amount, and date window.
 */
export function reconcilePendingWithBooked(
    pendingTxs: readonly NormalizedTransaction[],
    bookedTxs: readonly NormalizedTransaction[],
    windowDays = 5,
): ReconciliationReport {
    const usedBooked = new Set<number>();
    const matched: ReconciledPair[] = [];
    const remainingPending: NormalizedTransaction[] = [];

    for (const pending of pendingTxs) {
        let bestIdx = -1;
        let bestDayDelta = Number.POSITIVE_INFINITY;

        for (let i = 0; i < bookedTxs.length; i += 1) {
            if (usedBooked.has(i)) {
                continue;
            }
            const booked = bookedTxs[i];

            if (
                pending.bankId !== booked.bankId ||
                pending.currency !== booked.currency ||
                pending.creditDebit !== booked.creditDebit ||
                pending.amountMinor !== booked.amountMinor
            ) {
                continue;
            }

            if (
                !pending.accountIban.startsWith('UNKNOWN-') &&
                pending.accountIban !== booked.accountIban
            ) {
                continue;
            }

            const delta = dayDiff(pending.bookingDate, booked.bookingDate);
            if (delta <= windowDays && delta < bestDayDelta) {
                bestIdx = i;
                bestDayDelta = delta;
            }
        }

        if (bestIdx >= 0) {
            usedBooked.add(bestIdx);
            matched.push({
                pending,
                booked: bookedTxs[bestIdx],
            });
        } else {
            remainingPending.push(pending);
        }
    }

    const unalertedBooked = bookedTxs.filter((_, idx) => !usedBooked.has(idx));

    return {
        matched,
        remainingPending,
        unalertedBooked,
    };
}
