import { amountOnLine, findDate } from '../dms/classifier.ts';
import type { Currency } from '../domain/types.ts';
import type { InsurancePolicy, PolicyKind, PremiumPeriod } from './policy.ts';

/** Values found in a policy document. Anything unclear stays null for the user to fill in. */
export type PolicySuggestion = Omit<InsurancePolicy, 'id' | 'docAsn' | 'insurer'>;

interface Money {
    currency: Currency;
    amountMinor: bigint;
}

const KIND_WORDS: Array<[PolicyKind, RegExp]> = [
    ['VEHICLE', /motorfahrzeug|autoversicherung|fahrzeugversicherung|kasko|car insurance/gi],
    ['HOUSEHOLD', /hausrat|household|contents insurance/gi],
    ['LEGAL', /rechtsschutz|legal protection/gi],
    ['TRAVEL', /reiseversicherung|annullation|travel insurance/gi],
    ['LIFE', /lebensversicherung|todesfall|life insurance/gi],
    ['BUILDING', /gebäudeversicherung|building insurance/gi],
    ['HEALTH', /krankenkasse|krankenversicherung|krankenpflege|grundversicherung|health insurance|\bKVG\b/gi],
    ['LIABILITY', /haftpflicht|liability/gi],
    ['ACCIDENT', /unfallversicherung|accident insurance/gi],
];

const PERIOD_WORDS: Array<[PremiumPeriod, RegExp]> = [
    ['HALF_YEAR', /halbjähr|pro halbjahr|semi-annual/i],
    ['QUARTER', /vierteljähr|quartal|quarterly/i],
    ['MONTH', /monatlich|pro monat|monatspr|\/\s?monat|monthly|per month/i],
    ['YEAR', /jährlich|pro jahr|jahrespr|\/\s?jahr|yearly|annual|per year/i],
];

const NUMBER_LABEL =
    /(?:policen?|vertrags?|versicherungsschein|policy|contract)[-\s]*(?:nr\b\.?|nummer|no\b\.?|number)\s*:?\s*([A-Z]{0,4}[ .-]?\d[\d./-]*(?: \d[\d./-]*)*)/i;
const DEDUCTIBLE = /selbstbehalt|franchise|deductible/i;
const PREMIUM = /prämie|premium/i;
const PREMIUM_TOTAL = /total|gesamt|zu bezahlen/i;
const END = /ablauf|vertragsende|vertragsdauer|versicherungsdauer|(?:gültig|läuft) bis|expiry|valid until|end of (?:contract|policy)/i;
const CANCEL_BY = /kündbar bis|kündigung.{0,40}\bbis\b|cancel.{0,40}\bby\b/i;
const NOTICE = /kündigungsfrist|notice period/i;
const COVERED = /versicherungssumme|deckungssumme|versicherte (?:gefahren|leistungen|sachen|risiken)|gedeckt|^deckung|sum insured|coverage/i;

const MAX_COVERAGE_CHARS = 500;
const NUMBER_WORDS: Record<string, number> = { ein: 1, einen: 1, zwei: 2, drei: 3, sechs: 6, zwölf: 12, one: 1, two: 2, three: 3, six: 6 };

/** Policies often print round amounts without cents, such as "CHF 200". */
function moneyOn(line: string): Money | null {
    const round = /(?<![A-Za-z])(CHF|EUR|USD|Fr\.)\s{0,3}(\d{1,3}(?:['’]\d{3})+|\d{1,7})(?![\d.,'’]*\d|\s?%)/i.exec(line);
    if (round) {
        const code = round[1].toUpperCase();
        const currency = code === 'EUR' || code === 'USD' ? code : 'CHF';
        return { currency, amountMinor: BigInt(round[2].replace(/\D/g, '')) * 100n };
    }
    return amountOnLine(line, 'CHF') ?? null;
}

/** The value next to a label, or on the next line, where PDFs often put it. */
function valueAt<T>(lines: readonly string[], i: number, label: RegExp, read: (part: string) => T | null): T | null {
    const start = label.exec(lines[i])?.index ?? 0;
    const next = lines[i + 1] ?? '';
    return read(lines[i].slice(start)) ?? (/^\D{0,6}\d/.test(next) ? read(next) : null);
}

/** Several different amounts mean the document needs a person to choose. */
function onlyAmount(amounts: readonly Money[]): Money | null {
    const first = amounts[0];
    return first && amounts.every((a) => a.amountMinor === first.amountMinor && a.currency === first.currency) ? first : null;
}

function amountsFor(lines: readonly string[], label: RegExp): Array<Money & { line: string }> {
    return lines.flatMap((line, i) => {
        const money = label.test(line) ? valueAt(lines, i, label, moneyOn) : null;
        return money ? [{ ...money, line }] : [];
    });
}

function periodIn(text: string): PremiumPeriod | null {
    return PERIOD_WORDS.find(([, words]) => words.test(text))?.[0] ?? null;
}

function detectKind(text: string): PolicyKind {
    let best: PolicyKind = 'OTHER';
    let bestHits = 0;
    for (const [kind, words] of KIND_WORDS) {
        const hits = text.match(words)?.length ?? 0;
        if (hits > bestHits) {
            best = kind;
            bestHits = hits;
        }
    }
    return best;
}

/** In "01.01.2026 bis 31.12.2028" the end is the second date. */
function endDateIn(part: string): string | null {
    return findDate(part.split(/\bbis\b|\buntil\b|[–—]|\s-\s/i).at(-1) ?? '');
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

function noticeMonths(part: string): number | null {
    const m = /(\d{1,2}|[a-zäöü]+)[\s-]*(?:monat|month)/i.exec(part);
    if (!m) return null;
    const months = /^\d/.test(m[1]) ? Number(m[1]) : NUMBER_WORDS[m[1].toLowerCase()];
    return months && months <= 12 ? months : null;
}

export function readPolicy(text: string): PolicySuggestion {
    const clean = text.normalize('NFC').slice(0, 200_000);
    const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const firstValue = <T>(label: RegExp, read: (part: string) => T | null): T | null => {
        for (let i = 0; i < lines.length; i += 1) {
            const value = label.test(lines[i]) ? valueAt(lines, i, label, read) : null;
            if (value !== null) return value;
        }
        return null;
    };

    const premiums = amountsFor(lines, PREMIUM);
    const premium = onlyAmount(premiums.filter((p) => PREMIUM_TOTAL.test(p.line))) ?? onlyAmount(premiums);
    const premiumLine = premiums.find((p) => p.amountMinor === premium?.amountMinor)?.line ?? '';
    const deductible = onlyAmount(amountsFor(lines, DEDUCTIBLE));

    const endDate = firstValue(END, endDateIn);
    const months = firstValue(NOTICE, noticeMonths);
    const printedCancelBy = firstValue(CANCEL_BY, endDateIn);
    const cancelBy = printedCancelBy ?? (endDate && months ? lastDayOfNotice(endDate, months) : null);

    const coverage = lines.filter((l) => COVERED.test(l)).slice(0, 6).join('\n').slice(0, MAX_COVERAGE_CHARS);

    return {
        kind: detectKind(clean),
        policyNumber: NUMBER_LABEL.exec(clean)?.[1].trim().slice(0, 40) ?? null,
        coverage: coverage || null,
        currency: premium?.currency ?? deductible?.currency ?? 'CHF',
        deductibleMinor: deductible?.amountMinor ?? null,
        premiumMinor: premium?.amountMinor ?? null,
        premiumPeriod: premium ? periodIn(premiumLine) : null,
        endDate,
        // A date after the end of the policy was misread.
        cancelBy: cancelBy && endDate && cancelBy > endDate ? null : cancelBy,
    };
}
