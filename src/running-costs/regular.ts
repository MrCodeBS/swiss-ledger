import type { Currency } from '../domain/types.ts';

export type Interval = 'MONTH' | 'QUARTER' | 'HALF_YEAR' | 'YEAR';

/** Days between two payments, and days after the last one until it counts as stopped. */
const RULES: Record<Interval, { perYear: bigint; from: number; to: number; stopped: number }> = {
    MONTH: { perYear: 12n, from: 25, to: 36, stopped: 45 },
    QUARTER: { perYear: 4n, from: 84, to: 98, stopped: 110 },
    HALF_YEAR: { perYear: 2n, from: 175, to: 190, stopped: 205 },
    YEAR: { perYear: 1n, from: 355, to: 375, stopped: 390 },
};
const INTERVALS = Object.keys(RULES) as Interval[];

/** Payments to one receiver, oldest first. */
export type PaymentSeries = ReadonlyArray<{ date: string; amountMinor: bigint }>;

export interface RegularCost {
    interval: Interval;
    /** The amount changed at least once. */
    varies: boolean;
    /** What was paid last. */
    amountMinor: bigint;
    yearlyMinor: bigint;
}

export interface FixedCost {
    currency: Currency;
    interval: Interval;
    amountMinor: bigint;
}

export interface CostTotal {
    currency: Currency;
    monthlyMinor: bigint;
    yearlyMinor: bigint;
}

export const yearlyAmount = ({ interval, amountMinor }: Pick<FixedCost, 'interval' | 'amountMinor'>) => amountMinor * RULES[interval].perYear;

const daysBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;

function regularCost(payments: PaymentSeries, asOf: string): RegularCost | null {
    let interval: Interval | undefined;
    let repeats = 0;
    let varies = false;
    for (let i = 1; i < payments.length; i += 1) {
        const [before, now] = [payments[i - 1], payments[i]];
        const days = daysBetween(before.date, now.date);
        const alike = now.amountMinor * 2n <= before.amountMinor * 3n && before.amountMinor * 2n <= now.amountMinor * 3n;
        const found = alike ? INTERVALS.find((n) => days >= RULES[n].from && days <= RULES[n].to) : undefined;
        if (found !== interval) {
            interval = found;
            repeats = 0;
            varies = false;
        }
        if (!found) continue;
        repeats += 1;
        if (now.amountMinor !== before.amountMinor) varies = true;
    }
    const last = payments.at(-1);
    // Twice a year apart is enough for the same amount. Anything else could be a coincidence.
    if (!last || !interval || !(repeats >= 2 || (interval === 'YEAR' && !varies))) return null;
    if (daysBetween(last.date, asOf) > RULES[interval].stopped) return null;
    return { interval, varies, amountMinor: last.amountMinor, yearlyMinor: yearlyAmount({ interval, amountMinor: last.amountMinor }) };
}

/** TypeScript version of running_costs.cbl. Null for payments that are not regular, or no longer. */
export function regularCosts(series: readonly PaymentSeries[], asOf: string): Array<RegularCost | null> {
    return series.map((payments) => regularCost(payments, asOf));
}

/** TypeScript version of running_costs.cbl: one total per currency. */
export function totalCosts(costs: readonly FixedCost[]): CostTotal[] {
    const yearly = new Map<Currency, bigint>();
    for (const cost of costs) yearly.set(cost.currency, (yearly.get(cost.currency) ?? 0n) + yearlyAmount(cost));
    return Array.from(yearly, ([currency, yearlyMinor]) => ({ currency, monthlyMinor: (yearlyMinor + 6n) / 12n, yearlyMinor }))
        .sort((a, b) => (a.currency < b.currency ? -1 : 1));
}
