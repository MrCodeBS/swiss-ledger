import { isValidIsoDate } from '../dms/classifier.ts';
import { parseDecimalToMinor } from '../domain/money.ts';
import type { Currency } from '../domain/types.ts';

export const POLICY_KINDS = [
    'HEALTH', 'ACCIDENT', 'HOUSEHOLD', 'LIABILITY', 'VEHICLE', 'LEGAL', 'TRAVEL', 'LIFE', 'BUILDING', 'OTHER',
] as const;
export type PolicyKind = (typeof POLICY_KINDS)[number];

const PAYMENTS_PER_YEAR = { MONTH: 12n, QUARTER: 4n, HALF_YEAR: 2n, YEAR: 1n };
export type PremiumPeriod = keyof typeof PAYMENTS_PER_YEAR;

export interface InsurancePolicy {
    id: string;
    /** The archived policy document, if there is one. */
    docAsn: number | null;
    kind: PolicyKind;
    insurer: string;
    policyNumber: string | null;
    coverage: string | null;
    currency: Currency;
    deductibleMinor: bigint | null;
    premiumMinor: bigint | null;
    premiumPeriod: PremiumPeriod | null;
    endDate: string | null;
    /** The last day a cancellation may reach the insurer. */
    cancelBy: string | null;
}

export type PolicyForm = Partial<Record<string, unknown>>;

function readText(form: PolicyForm, field: string, max: number): string | null {
    const value = form[field];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw new Error(`Invalid ${field}`);
    const text = value.trim();
    if (text.length > max) throw new Error(`${field} is longer than ${max} characters`);
    return text || null;
}

function readChoice<T extends string>(form: PolicyForm, field: string, choices: readonly T[]): T | null {
    const value = readText(form, field, 20);
    if (value === null) return null;
    if (!(choices as readonly string[]).includes(value)) throw new Error(`Invalid ${field}: ${value}`);
    return value as T;
}

function readAmount(form: PolicyForm, field: string): bigint | null {
    const value = readText(form, field, 15);
    if (value === null) return null;
    const minor = parseDecimalToMinor(value.replaceAll('’', "'"));
    if (minor < 0n) throw new Error(`${field} cannot be negative`);
    return minor;
}

function readDate(form: PolicyForm, field: string): string | null {
    const value = readText(form, field, 10);
    if (value !== null && !isValidIsoDate(value)) throw new Error(`Invalid ${field}: ${value}`);
    return value;
}

/** Checks the values from the form. Throws with a message for the user. */
export function parsePolicyForm(id: string, form: PolicyForm): InsurancePolicy {
    const insurer = readText(form, 'insurer', 80);
    if (!insurer) throw new Error('Enter the insurer');

    const docAsn = form.docAsn ?? null;
    if (docAsn !== null && !(Number.isInteger(docAsn) && Number(docAsn) > 0)) throw new Error('Invalid docAsn');

    const premiumMinor = readAmount(form, 'premium');
    const premiumPeriod = readChoice(form, 'premiumPeriod', Object.keys(PAYMENTS_PER_YEAR) as PremiumPeriod[]);
    if (premiumMinor !== null && premiumPeriod === null) throw new Error('Choose how often the premium is paid');

    const endDate = readDate(form, 'endDate');
    const cancelBy = readDate(form, 'cancelBy');
    if (endDate && cancelBy && cancelBy > endDate) throw new Error('The cancel-by date is after the end of the policy');

    return {
        id,
        docAsn: docAsn as number | null,
        kind: readChoice(form, 'kind', POLICY_KINDS) ?? 'OTHER',
        insurer,
        policyNumber: readText(form, 'policyNumber', 40),
        coverage: readText(form, 'coverage', 500),
        currency: readChoice<Currency>(form, 'currency', ['CHF', 'EUR', 'USD']) ?? 'CHF',
        deductibleMinor: readAmount(form, 'deductible'),
        premiumMinor,
        premiumPeriod: premiumMinor === null ? null : premiumPeriod,
        endDate,
        cancelBy,
    };
}

/** The last day of notice. Rounds towards the earlier day, because being late costs a year. */
export function lastDayOfNotice(endDate: string, months: number): string {
    const end = new Date(`${endDate}T00:00:00Z`);
    // A policy that ends on 1 January at 00:00 has 31 December as its last day.
    if (end.getUTCDate() === 1) end.setUTCDate(0);
    const isMonthEnd = new Date(end.getTime() + 86_400_000).getUTCDate() === 1;
    const lastOfMonth = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - months + 1, 0));
    if (!isMonthEnd && end.getUTCDate() < lastOfMonth.getUTCDate()) lastOfMonth.setUTCDate(end.getUTCDate());
    return lastOfMonth.toISOString().slice(0, 10);
}

export interface YearlyPremium {
    currency: Currency;
    amountMinor: bigint;
}

/** TypeScript version of insurance_calc.cbl: one total per currency. */
export function yearlyPremiums(policies: readonly InsurancePolicy[]): YearlyPremium[] {
    const totals = new Map<Currency, bigint>();
    for (const p of policies) {
        if (p.premiumMinor === null || p.premiumPeriod === null) continue;
        const yearly = p.premiumMinor * PAYMENTS_PER_YEAR[p.premiumPeriod];
        totals.set(p.currency, (totals.get(p.currency) ?? 0n) + yearly);
    }
    return Array.from(totals, ([currency, amountMinor]) => ({ currency, amountMinor })).sort((a, b) => (a.currency < b.currency ? -1 : 1));
}
