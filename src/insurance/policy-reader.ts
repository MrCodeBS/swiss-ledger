import { amountOnLine, findDate } from '../dms/classifier.ts';
import { lastDayOfNoticeWithCobol } from '../cobol/insurance.ts';
import type { Currency } from '../domain/types.ts';
import { PREMIUM_HEAD, readCoverage } from './coverage-reader.ts';
import { healthDeadlines, readNotes } from './notes.ts';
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
    ['HEALTH', /krankenkasse|krankenversicherung|krankenpflege|grundversicherung|spitalzusatz|spitaltaggeld|krankenzusatz|health insurance|\bKVG\b/gi],
    ['LIABILITY', /haftpflicht|liability/gi],
    ['ACCIDENT', /unfallversicherung|unfalldeckung|accident insurance|accident cover/gi],
];

const PERIOD_WORDS: Array<[PremiumPeriod, RegExp]> = [
    ['HALF_YEAR', /halbjähr|pro halbjahr|semi-annual/i],
    ['QUARTER', /vierteljähr|quartal|quarterly/i],
    ['MONTH', /monatlich|pro monat|monatspr|\/\s?monat|monthly|per month/i],
    ['YEAR', /jährlich|pro jahr|jahrespr|\/\s?jahr|yearly|annual|per year/i],
];

const NUMBER_LABEL =
    /(?:policen?|vertrags?|versicherungsschein|policy|contract)[-\s]*(?:nr\b\.?|nummer|no\b\.?|number)\s*:?\s*([A-Z]{0,4}[ .-]?\d[\d./-]*(?: \d[\d./-]*)*)/i;
/** Health insurers identify a policy by the number of the insured person. */
const PERSON_NUMBER = /versicherten[-\s]*(?:nr\b\.?|nummer)\s*:?\s*(\d[\d.-]{4,20})/i;
/** Some insurers print "Police 12.345.678" without "Nr.". */
const SHORT_NUMBER_LABEL = /\b(?:police|policy)\s*:?\s*([A-Z]{0,4}[ .-]?\d[\d./-]*(?: \d[\d./-]*)*)/i;
const DEDUCTIBLE = /selbstbehalt|franchise|deductible/i;
const PREMIUM = /prämie|premium/i;
const PERIOD_TOTAL = /^total (?:pro|per) (?:monat|quartal|halbjahr|jahr|month|quarter|year)\b/i;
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

/** The sum, if there are subtotals that add up to it. */
function grandTotal(amounts: readonly Money[]): Money | null {
    const different = amounts.filter((a, i) => amounts.findIndex((b) => b.amountMinor === a.amountMinor) === i);
    const all = different.reduce((sum, a) => sum + a.amountMinor, 0n);
    return different.length > 2 ? (different.find((a) => a.amountMinor * 2n === all) ?? null) : null;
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

/** The kind of insurance that is named first. */
export function kindIn(text: string): PolicyKind | null {
    const found = KIND_WORDS.map(([kind, words]) => ({ kind, at: text.search(words) })).filter((k) => k.at >= 0);
    return found.sort((a, b) => a.at - b.at)[0]?.kind ?? null;
}

const COMPANY = /\b(?:AG|SA|GmbH|Ltd|Genossenschaft)\b/;

function detectKind(text: string, lines: readonly string[]): PolicyKind {
    // The title decides. Company names do not: a life insurer also sells car insurance.
    const title = lines.slice(0, 15).find((l) => l.length <= 70 && !/\d/.test(l) && !COMPANY.test(l) && /(?:versicherung|police|schutz|insurance|policy)$/i.test(l) && kindIn(l));
    if (title) return kindIn(title) ?? 'OTHER';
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

function noticeMonths(part: string): number | null {
    const m = /(\d{1,2}|[a-zäöü]+)[\s-]*(?:monat|month)/i.exec(part);
    if (!m) return null;
    const months = /^\d/.test(m[1]) ? Number(m[1]) : NUMBER_WORDS[m[1].toLowerCase()];
    return months && months <= 12 ? months : null;
}

function readPolicyNumber(text: string): string | null {
    const labelled = NUMBER_LABEL.exec(text)?.[1];
    if (labelled) return labelled.trim().slice(0, 40);
    const short = SHORT_NUMBER_LABEL.exec(text)?.[1].trim() ?? '';
    if (short.replace(/\D/g, '').length >= 6 && !findDate(short)) return short.slice(0, 40);
    return PERSON_NUMBER.exec(text)?.[1] ?? null;
}

const cleanText = (text: string) => text.normalize('NFC').slice(0, 200_000);
const linesOf = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

const BILL_TITLE = /^(?:prämien)?rechnung\b|^(?:premium )?invoice\b|^(?:zahlungserinnerung|mahnung)\b|^zahlbar bis\b|^payable by\b/i;
const POLICY_TITLE = /\bpolicen?\b|versicherungs(?:police|ausweis|schein|vertrag)|\bpolicy\b/i;
/** Clear enough to count whatever category the document was filed under. */
const CLEAR_TITLE = /versicherungs(?:police|schein|vertrag)\b|\binsurance policy\b/i;
/** A heading such as "Police Grundversicherung (KVG)", which can come after a cover letter. */
const POLICY_HEADING = /^police\s+\p{L}*versicherung\b/iu;
/** Letters that mention a policy but are not one. */
const OTHER_TITLE = /leistungsabrechnung|schadenmeldung|schadenanzeige|offerte|(?<!gemäss )\bantrag|kündigungsbestätigung|\bquote\b|\bclaim\b/i;

/** Whether a document is a policy, a bill for one, or something else from an insurer. */
export function documentRole(text: string): 'POLICY' | 'BILL' | 'OTHER' {
    const clean = cleanText(text);
    const lines = linesOf(clean);
    const top = lines.slice(0, 15);
    const bill = top.findIndex((l) => BILL_TITLE.test(l));
    const policy = top.findIndex((l) => POLICY_TITLE.test(l));
    if (top.some((l) => OTHER_TITLE.test(l))) return 'OTHER';
    const hasItems = readCoverage(lines).items.length > 0;
    // A policy can have its first bill printed below.
    if (bill >= 0 && !(policy >= 0 && policy < bill && hasItems)) return 'BILL';
    if (policy < 0) return 'OTHER';
    return hasItems || readPolicyNumber(clean) || lines.some((l) => END.test(l) && endDateIn(l)) ? 'POLICY' : 'OTHER';
}

export function hasPolicyTitle(text: string): boolean {
    const lines = linesOf(cleanText(text));
    return lines.slice(0, 15).some((l) => CLEAR_TITLE.test(l)) || lines.some((l) => l.length <= 60 && POLICY_HEADING.test(l));
}

const NUMBER_LINE = /^policen?[-\s]*(?:nr|nummer)/i;
/** "Anna Muster, 8000 Zürich". The insured person is the first one after the number. */
const PERSON_LABEL = /^(?:versicherte person|insured person)\s*:\s*(?:(?:Herrn?|Frau|Mrs?\.?)\s+)?(\p{Lu}[\p{L}.'’ -]{2,60}?)(?=\s{2,}|,|$)/iu;
const PERSON_LINE = /^(\p{Lu}[\p{L}.'’ -]{2,60}), \d{4} \p{Lu}/u;

/** The lines of each policy in a document. A page with a known number belongs to the same policy. */
function splitPolicies(lines: readonly string[]): string[][] {
    const parts = new Map<string, string[]>();
    let current: string[] = [];
    lines.forEach((line, i) => {
        const number = NUMBER_LINE.test(line) ? NUMBER_LABEL.exec(line)?.[1].replace(/\D/g, '') : undefined;
        if (number) {
            const known = parts.get(number);
            // The heading is printed above the number.
            const heading = POLICY_HEADING.test(lines[i - 1] ?? '') ? [lines[i - 1]] : [];
            if (known !== current) {
                if (heading.length > 0) current.pop();
                current = known ?? [];
                current.push(...heading);
                parts.set(number, current);
            }
        }
        current.push(line);
    });
    return [...parts.values()];
}

/** Every policy in a document. Insurers send those of a family together. */
export function readPolicies(text: string): PolicySuggestion[] {
    const parts = documentRole(text) === 'POLICY' ? splitPolicies(linesOf(cleanText(text))) : [];
    if (parts.length < 2) return [readPolicy(text)];
    return parts.map((lines) => {
        const policy = readPolicy(lines.join('\n'));
        const person = lines.map((l) => PERSON_LINE.exec(l)?.[1]).find(Boolean);
        return { ...policy, person: person ?? policy.person };
    });
}

export function readPolicy(text: string): PolicySuggestion {
    const clean = cleanText(text);
    const lines = linesOf(clean);
    const firstValue = <T>(label: RegExp, read: (part: string) => T | null): T | null => {
        for (let i = 0; i < lines.length; i += 1) {
            const value = label.test(lines[i]) ? valueAt(lines, i, label, read) : null;
            if (value !== null) return value;
        }
        return null;
    };

    const labelled = amountsFor(lines, PREMIUM);
    const premiums = labelled.length > 0 ? labelled : amountsFor(lines, PERIOD_TOTAL);
    const totals = premiums.filter((p) => PREMIUM_TOTAL.test(p.line));
    const premium = onlyAmount(totals) ?? grandTotal(totals) ?? onlyAmount(premiums);
    const premiumLine = premiums.find((p) => p.amountMinor === premium?.amountMinor)?.line ?? '';
    const deductible = onlyAmount(amountsFor(lines, DEDUCTIBLE));

    const endDate = firstValue(END, endDateIn);
    const months = firstValue(NOTICE, noticeMonths);
    const printedCancelBy = firstValue(CANCEL_BY, endDateIn);
    const kind = detectKind(clean, lines);
    const written = printedCancelBy ?? (endDate && months ? lastDayOfNoticeWithCobol(endDate, months).cancelBy : null);
    const deadlines = kind === 'HEALTH' && !written ? healthDeadlines(lines, endDate) : null;
    // One policy can hold both parts. The earlier date is in time for either.
    const cancelBy = written ?? [deadlines?.basic, deadlines?.supplementary].filter((d) => typeof d === 'string').sort()[0] ?? null;

    const printed = readCoverage(lines);
    const currency = premium?.currency ?? deductible?.currency ?? printed.items.find((i) => i.currency)?.currency ?? 'CHF';
    const items = printed.items.map(({ currency: printedIn, ...item }) =>
        printedIn === null || printedIn === currency ? item : { ...item, limitMinor: null, deductibleMinor: null },
    );
    // What could not be read as a line stays available as text.
    const unread = lines.filter((l, i) => COVERED.test(l) && !printed.usedLines.has(i)).slice(0, 6);
    const notes = readNotes(lines, printed.shares, currency, premium?.amountMinor ?? null, deadlines);
    const coverage = [...new Set([...notes, ...unread])].join('\n').slice(0, MAX_COVERAGE_CHARS);

    return {
        kind,
        person: lines.map((l) => PERSON_LABEL.exec(l)?.[1]).find(Boolean) ?? null,
        policyNumber: readPolicyNumber(clean),
        coverage: coverage || null,
        items,
        currency,
        deductibleMinor: deductible?.amountMinor ?? null,
        premiumMinor: premium?.amountMinor ?? null,
        premiumPeriod: premium ? (periodIn(premiumLine) ?? periodIn(lines.find((l) => PREMIUM_HEAD.test(l)) ?? '')) : null,
        endDate,
        // A date after the end of the policy was misread.
        cancelBy: cancelBy && endDate && cancelBy > endDate ? null : cancelBy,
    };
}
