import type { CoverageItem, InsurancePolicy } from './policy.ts';

/** Basic insurance is the same everywhere. What supplementary insurance pays depends on its type. */
export type SupplementaryType = 'HOSPITAL' | 'DAILY_ALLOWANCE' | 'DENTAL' | 'OUTPATIENT' | 'ALTERNATIVE' | 'TRAVEL' | 'LUMP_SUM';
export type HospitalWard = 'GENERAL' | 'SEMI_PRIVATE' | 'PRIVATE' | 'FLEXIBLE';

export interface HealthItem {
    /** KVG is basic, VVG is supplementary. Null if the policy does not say. */
    law: 'KVG' | 'VVG' | null;
    type: SupplementaryType | null;
    ward: HospitalWard | null;
}

export interface HealthParts {
    basic: boolean;
    supplementary: boolean;
    types: SupplementaryType[];
}

const BASIC = /\(KVG\)|grundversicherung|krankenpflegeversicherung|hausarzt|\bHMO\b|telmed|basic (?:health )?insurance/i;
const TYPES: Array<[SupplementaryType, RegExp]> = [
    // "Spitaltaggeld" pays money per day, not the hospital.
    ['DAILY_ALLOWANCE', /taggeld|daily allowance/i],
    ['DENTAL', /zahn|dental/i],
    ['HOSPITAL', /spital|hospital/i],
    ['OUTPATIENT', /ambulant|outpatient/i],
    ['ALTERNATIVE', /alternativ|komplementär|naturheil|complementary/i],
    ['TRAVEL', /reise|ausland|travel/i],
    ['LUMP_SUM', /todesfall|invalidität|kapital|lump sum/i],
];
const WARDS: Array<[HospitalWard, RegExp]> = [
    ['SEMI_PRIVATE', /halbprivat|semi-?private/i],
    ['PRIVATE', /privat/i],
    ['FLEXIBLE', /flex/i],
    ['GENERAL', /allgemeine? abteilung|general ward/i],
];

const findIn = <T>(words: ReadonlyArray<[T, RegExp]>, ...texts: string[]): T | null =>
    texts.map((text) => words.find(([, w]) => w.test(text))?.[0]).find((t) => t !== undefined) ?? null;

/** What kind of health insurance a line is. The notes hold more about the same product. */
export function healthItem(item: CoverageItem, notes: string | null): HealthItem {
    if (!item.covered) return { law: null, type: null, ward: null };
    const product = `${item.name.split(':')[0]}:`;
    const details = notes?.split('\n').find((l) => l.startsWith(product))?.slice(product.length) ?? '';
    const isSupplementary = /\(VVG\)/i.test(item.name);
    if (!isSupplementary && BASIC.test(item.name)) return { law: 'KVG', type: null, ward: null };
    const type = findIn(TYPES, item.name, details);
    return {
        law: isSupplementary || type ? 'VVG' : null,
        type,
        ward: type === 'HOSPITAL' ? findIn(WARDS, item.name, details) : null,
    };
}

export function healthParts(policy: InsurancePolicy): HealthParts {
    const items = policy.items.map((item) => healthItem(item, policy.coverage));
    const noted = (label: string) => policy.coverage?.split('\n').some((l) => l.startsWith(label)) ?? false;
    return {
        basic: items.some((i) => i.law === 'KVG') || noted('Basic (KVG)'),
        supplementary: items.some((i) => i.law === 'VVG') || noted('Supplementary (VVG)'),
        types: [...new Set(items.flatMap((i) => i.type ?? []))],
    };
}

/** Whether two health policies may pay for the same. Unknown parts count as the same. */
export function sameHealthParts(a: InsurancePolicy, b: InsurancePolicy): boolean {
    const [x, y] = [healthParts(a), healthParts(b)];
    const isKnown = (p: HealthParts) => p.basic || p.supplementary;
    if (!isKnown(x) || !isKnown(y) || (x.basic && y.basic)) return true;
    if (!x.supplementary || !y.supplementary) return false;
    return x.types.length === 0 || y.types.length === 0 || x.types.some((t) => y.types.includes(t));
}
