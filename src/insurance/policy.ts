import { isValidIsoDate } from '../dms/classifier.ts';
import { parseDecimalToMinor } from '../domain/money.ts';
import type { Currency } from '../domain/types.ts';

export const POLICY_KINDS = [
    'HEALTH', 'ACCIDENT', 'HOUSEHOLD', 'LIABILITY', 'VEHICLE', 'LEGAL', 'TRAVEL', 'LIFE', 'BUILDING', 'OTHER',
] as const;
export type PolicyKind = (typeof POLICY_KINDS)[number];

const PAYMENTS_PER_YEAR = { MONTH: 12n, QUARTER: 4n, HALF_YEAR: 2n, YEAR: 1n };
export type PremiumPeriod = keyof typeof PAYMENTS_PER_YEAR;

/** One line of what a policy covers or excludes. */
export interface CoverageItem {
    name: string;
    covered: boolean;
    limitMinor: bigint | null;
    deductibleMinor: bigint | null;
}

/** Began the note that said who a policy is for, before there was a field for it. */
export const INSURED_NOTE = 'Insured: ';

export interface InsurancePolicy {
    id: string;
    /** The archived policy document, if there is one. */
    docAsn: number | null;
    kind: PolicyKind;
    insurer: string;
    /** Who is insured. */
    person: string | null;
    policyNumber: string | null;
    coverage: string | null;
    currency: Currency;
    deductibleMinor: bigint | null;
    premiumMinor: bigint | null;
    premiumPeriod: PremiumPeriod | null;
    endDate: string | null;
    /** The last day a cancellation may reach the insurer. */
    cancelBy: string | null;
    items: CoverageItem[];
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

const MAX_ITEMS = 60;

function readItems(value: unknown): CoverageItem[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new Error('Invalid items');
    if (value.length > MAX_ITEMS) throw new Error(`A policy can have up to ${MAX_ITEMS} coverage lines`);
    return value.map((item: unknown) => {
        if (typeof item !== 'object' || item === null) throw new Error('Invalid coverage line');
        const line = item as PolicyForm;
        const name = readText(line, 'name', 100);
        if (!name) throw new Error('Enter a name for every coverage line');
        const covered = line.covered ?? true;
        if (typeof covered !== 'boolean') throw new Error('Invalid covered');
        return { name, covered, limitMinor: readAmount(line, 'limit'), deductibleMinor: readAmount(line, 'deductible') };
    });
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

    const person = readText(form, 'person', 80);
    const notes = readText(form, 'coverage', 500);
    const endDate = readDate(form, 'endDate');
    const cancelBy = readDate(form, 'cancelBy');
    if (endDate && cancelBy && cancelBy > endDate) throw new Error('The cancel-by date is after the end of the policy');

    return {
        id,
        docAsn: docAsn as number | null,
        kind: readChoice(form, 'kind', POLICY_KINDS) ?? 'OTHER',
        insurer,
        person,
        policyNumber: readText(form, 'policyNumber', 40),
        coverage: (person ? notes?.split('\n').filter((l) => !l.startsWith(INSURED_NOTE)).join('\n') : notes) || null,
        currency: readChoice<Currency>(form, 'currency', ['CHF', 'EUR', 'USD']) ?? 'CHF',
        deductibleMinor: readAmount(form, 'deductible'),
        premiumMinor,
        premiumPeriod: premiumMinor === null ? null : premiumPeriod,
        endDate,
        cancelBy,
        items: readItems(form.items),
    };
}

/** Coverage lines as stored in the database. JSON has no bigint, so amounts are text. */
export function itemsToText(items: readonly CoverageItem[]): string {
    return JSON.stringify(items, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value));
}

export function itemsFromText(text: string): CoverageItem[] {
    const toMinor = (value: string | null) => (value === null ? null : BigInt(value));
    const items = JSON.parse(text) as Array<{ name: string; covered: boolean; limitMinor: string | null; deductibleMinor: string | null }>;
    return items.map((i) => ({ name: i.name, covered: i.covered, limitMinor: toMinor(i.limitMinor), deductibleMinor: toMinor(i.deductibleMinor) }));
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

/** The same, moved to the Friday before if it falls on a weekend. */
export function lastWorkdayOfNotice(endDate: string, months: number): string {
    const day = new Date(`${lastDayOfNotice(endDate, months)}T00:00:00Z`);
    const daysAfterFriday = Math.max(0, ((day.getUTCDay() + 6) % 7) - 4);
    day.setUTCDate(day.getUTCDate() - daysAfterFriday);
    return day.toISOString().slice(0, 10);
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
