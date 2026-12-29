import type { Currency } from '../domain/types.ts';
import type { CoverageItem } from './policy.ts';

export interface PrintedItem extends CoverageItem {
    /** Null when no amount was printed with a currency. */
    currency: Currency | null;
}

export interface PrintedCoverage {
    items: PrintedItem[];
    /** Lines that became items or are table headings. */
    usedLines: Set<number>;
    /** Details without an amount, such as "Zahnpflegeversicherung: 75 % der Kosten". */
    shares: string[];
}

type Column = 'LIMIT' | 'DEDUCTIBLE' | 'PREMIUM';
type Cell = { minor: bigint | null; currency: Currency | null; text: string };

const LABELS: Array<[Column, string]> = [
    ['LIMIT', 'versicherungssummen?|deckungssummen?|höchstentschädigung|sum insured|insured sum|coverage limit'],
    ['DEDUCTIBLE', 'selbstbehalte?|jahresfranchise|franchise|deductible|excess'],
    ['PREMIUM', '(?:jahres|monats|netto|brutto)?prämien?|premiums?'],
];
const ANY_LABEL = new RegExp(`(?<![\\p{L}])(?:${LABELS.map(([, words]) => `(${words})`).join('|')})(?![\\p{L}])`, 'giu');

const DIGITS = String.raw`\d{1,3}(?:['’]\d{3})+|\d+`;
const CENTS = String.raw`[.,](?:\d{2}|[–—-]{1,2})`;
const CURRENCY = String.raw`(?:CHF|EUR|USD|Fr\.)`;
// Without a currency, a short number such as "Zone 3" is part of the name.
const AMOUNT = String.raw`${CURRENCY}\s*(?:${DIGITS})(?:${CENTS})?|(?:${DIGITS})(?:${CENTS})?\s*(?:CHF|EUR|USD)|(?:${DIGITS})${CENTS}|\d{1,3}(?:['’]\d{3})+|\d{3,9}|0`;
const UNLIMITED = 'unbegrenzt|unbeschränkt|unlimited';
const LAST_CELL = new RegExp(String.raw`(?:^|\s)(${AMOUNT}|\d{1,3}\s?%|[–—-]|kein(?:er|e)?|none|${UNLIMITED})$`, 'i');
const LABELLED_AMOUNT = new RegExp(String.raw`(?<![\p{L}\d.'’])(?:${AMOUNT})(?![\d'’%]|[.,]\d|\s?%)`, 'iu');
const MONEY = new RegExp(String.raw`${CURRENCY}\s*(?:${DIGITS})(?:${CENTS})?|(?:${DIGITS})(?:${CENTS})?\s*(?:CHF|EUR|USD)`, 'gi');

const COVER_WORD =
    /feuer|elementar|diebstahl|einbruch|raub|glas|wasser|haftpflicht|kasko|assistance|pannenhilfe|rechtsschutz|ambulant|zahn|spital|krankenpflege|krankenversicherung|reise|annullation|unfall|hausrat|wertsachen|invalidität|todesfall|parkschaden|insassen|fire|theft|burglary|water|liability|legal protection|dental|hospital|travel|accident|contents/i;
const NOT_A_COVER = /total|gesamt|prämie|premium|police|policy|vertrag|contract|rechnung|invoice|kunden|\bnr\b|nummer|number|datum|\bdate\b|zahlbar|telefon|phone|mwst|iban|konto|rabatt|stempel|postfach/i;
const NO_NAME = /^(?:pro|je|per|maximal|max|höchstens|bis|up to|die|der|das|ihre?|your|the)(?![\p{L}])/iu;

const NEGATED = String.raw`nicht (?:mit)?(?:versichert|gedeckt|eingeschlossen)|ausgeschlossen|not (?:covered|insured|included)|excluded`;
const EXCLUSION_HEAD = new RegExp(
    String.raw`^(?:(?:${NEGATED})e?n?(?: (?:gefahren|risiken|sachen|leistungen|schäden))?|ausschlüsse|exclusions)(?: (?:sind|ist|are|is))?(?:\s*:\s*|\s+|$)(.*)$`, 'i',
);
const EXCLUSION_TAIL = new RegExp(String.raw`^(.{2,100}?)\s*[:–-]?\s*(?:(?:ist|sind|is|are)\s+)?(?:${NEGATED})\.?$`, 'i');
/** "Unfalldeckung: Nein" and "ohne Unfall" on health policies. */
const WITHOUT = /^(?:ohne|without)\s+(.{2,50})$|^(.{2,50}?)\s*[:\s]\s*(?:nein|no)$/i;
const COVERED_LIST = /^(?:versicherte (?:gefahren|risiken|leistungen|sachen)|(?:mit)?versichert(?: sind)?|gedeckt(?: sind)?|insured|covered)\s*:\s*(\S.*)$/i;
/** Heads a list of premiums, such as "Versicherungen nach KVG    Monatsprämie CHF". */
export const PREMIUM_HEAD = /(?:monats|quartals|jahres)prämien?(?:\s+(?:in\s+)?(?:CHF|EUR|USD))?$/i;
const LAW = /^(?:KVG|VVG)\s+/;
/** A product name that says little by itself, such as "beispielo plus (VVG)   41.30". What it covers is printed below. */
const PRODUCT = /^(\p{L}.{1,60}?\s*\((?:KVG|VVG)\))\s+\d[\d'’]*\.\d{2}$/u;
const END_OF_PRODUCT = /^(?:total|schadenversicherung|summenversicherung|versicherungsdauer|stillschweigend|AVB|ZB|ZVB)\b|\d{2}\.\d{2}\.\d{4}/i;
const MAX_DETAILS = 6;
const TERMS_VERSION = /\s*\((?:AVB|ZVB|Ausgabe)[^)]*\)/i;
const AT_MOST = new RegExp(String.raw`^(?:höchstens|maximal|max\.)\s+(${CURRENCY}\s*(?:${DIGITS})(?:${CENTS})?)\s+(?:pro|je)\s+(?:kalender)?jahr\b`, 'i');
/** Whoever is insured through an employer leaves accidents out of the health insurance. */
const NO_ACCIDENT = /prämienanteil unfall\b.*\babgezogen/i;
const SHARE = /^(\d{1,3})\s?%\s+(?:der|des|vom|von|of)\s.{3,100}$/i;
const YEARLY_DEDUCTIBLE = /^(?:jahres)?franchise\b/i;
const BULLET = /^[-–•*·▪]\s*/;

const MAX_ITEMS = 40;
const MAX_NAME_CHARS = 100;

function cleanName(text: string): string {
    return text
        .replace(BULLET, '')
        .replace(/\s+/g, ' ')
        .replace(/^[\s:;,.–-]+|[\s:;,.–-]+$/g, '')
        .replace(/\s+(?:mit|bis|von|with|up to)$/i, '')
        .slice(0, MAX_NAME_CHARS)
        .trim();
}

function toCell(text: string): Cell {
    const code = /CHF|EUR|USD|Fr\./i.exec(text)?.[0].toUpperCase();
    const currency = code === undefined ? null : code === 'EUR' || code === 'USD' ? code : 'CHF';
    const amount = /%/.test(text) ? null : /(\d[\d'’]*)(?:[.,](\d{2}))?/.exec(text);
    return { minor: amount ? BigInt(amount[1].replace(/\D/g, '')) * 100n + BigInt(amount[2] ?? 0) : null, currency, text };
}

/** Splits "Feuer  CHF 80'000  –" into the name and its cells. */
function splitRow(line: string): { name: string; cells: Cell[] } {
    let rest = line.trim();
    const cells: Cell[] = [];
    for (let m = LAST_CELL.exec(rest); m && cells.length < 6; m = LAST_CELL.exec(rest)) {
        cells.unshift(toCell(m[1]));
        rest = rest.slice(0, m.index).trim();
    }
    return { name: cleanName(rest), cells };
}

function labelsOn(line: string): Array<{ column: Column; start: number; end: number }> {
    return Array.from(line.matchAll(ANY_LABEL), (m) => ({
        column: LABELS[m.slice(1).findIndex(Boolean)][0],
        start: m.index,
        end: m.index + m[0].length,
    }));
}

/** The order of the columns, if the line is the heading of a coverage table. */
function tableColumns(line: string): Column[] | null {
    if (/\d/.test(line)) return null;
    const columns = labelsOn(line).map((l) => l.column);
    const otherWords = line.replace(ANY_LABEL, ' ').split(/[\s/|]+/).filter(Boolean).length;
    if (otherWords > 5 || new Set(columns).size !== columns.length) return null;
    return columns.includes('LIMIT') || (columns.includes('DEDUCTIBLE') && columns.length > 1) ? columns : null;
}

function covered(name: string, limit: Cell | undefined, deductible: Cell | undefined): PrintedItem {
    return {
        name: limit && new RegExp(UNLIMITED, 'i').test(limit.text) ? `${name} (${limit.text})` : name,
        covered: true,
        limitMinor: limit?.minor ?? null,
        deductibleMinor: deductible?.minor ?? null,
        currency: limit?.currency ?? deductible?.currency ?? null,
    };
}

function readTableRow(line: string, columns: readonly Column[]): PrintedItem | null {
    const { name, cells } = splitRow(line);
    if (!/\p{L}{2}/u.test(name) || NOT_A_COVER.test(name)) return null;
    if (cells.length === 0 && !(COVER_WORD.test(name) && name.length <= 60)) return null;
    // With a cell missing, nobody can tell which column an amount belongs to.
    const at = (column: Column) => (cells.length === columns.length ? cells[columns.indexOf(column)] : undefined);
    return covered(name, at('LIMIT'), at('DEDUCTIBLE'));
}

/** "Diebstahl: Versicherungssumme CHF 2000, Selbstbehalt CHF 200", or a known cover with its price. */
function readSingleLine(line: string): PrintedItem | null {
    const labels = labelsOn(line);
    const amountAfter = (column: Column): Cell | undefined => {
        const i = labels.findIndex((l) => l.column === column);
        const amount = i < 0 ? null : LABELLED_AMOUNT.exec(line.slice(labels[i].end, labels[i + 1]?.start));
        return amount ? toCell(amount[0]) : undefined;
    };
    const limit = amountAfter('LIMIT');
    const deductible = amountAfter('DEDUCTIBLE');
    const isPremium = labels.some((l) => l.column === 'PREMIUM');
    if (!limit && isPremium) return null;

    const amounts = line.match(MONEY) ?? [];
    let name = line.replace(ANY_LABEL, ' ').replace(MONEY, ' ');
    if (limit || deductible) name = name.replace(new RegExp(LABELLED_AMOUNT.source, 'giu'), ' ');
    name = cleanName(name.replace(/\s*[,;:]\s*(?=[,;:]|\s*$)/g, ' '));
    if (!/\p{L}{2}/u.test(name) || name.length > 80 || NOT_A_COVER.test(name) || NO_NAME.test(name)) return null;
    if (!limit && !(COVER_WORD.test(name) && amounts.length > 0)) return null;
    return covered(name, limit, deductible);
}

/** The name in a list of premiums. The amount is what it costs, not what it covers. */
function premiumListName(line: string): string | null {
    const { name, cells } = splitRow(line);
    const isCover = /versicherung/i.test(name) || COVER_WORD.test(name);
    return isCover && !NOT_A_COVER.test(name) && cells.some((c) => /[.,]\d{2}$/.test(c.text)) ? cleanName(name.replace(LAW, '').replace(TERMS_VERSION, '')) : null;
}

/** Lists what is covered and what is not. An amount that could mean two things stays empty. */
export function readCoverage(lines: readonly string[]): PrintedCoverage {
    const items: PrintedItem[] = [];
    const usedLines = new Set<number>();
    const shares: string[] = [];
    const add = (i: number, item: PrintedItem) => {
        usedLines.add(i);
        const known = items.some((o) => o.covered === item.covered && o.name.toLowerCase() === item.name.toLowerCase());
        if (item.name && !known && items.length < MAX_ITEMS) items.push(item);
    };
    const addNames = (i: number, list: string, isCovered: boolean) => {
        for (const part of list.split(/[,;]\s+/)) {
            add(i, { name: cleanName(part), covered: isCovered, limitMinor: null, deductibleMinor: null, currency: null });
        }
    };

    let inPremiumList = false;
    let listed: PrintedItem | undefined;
    let columns: Column[] | null = null;
    let otherLines = 0;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const excluded = EXCLUSION_HEAD.exec(line.replace(BULLET, ''));
        if (excluded) {
            columns = null;
            usedLines.add(i);
            if (excluded[1]) addNames(i, excluded[1], false);
            else while (BULLET.test(lines[i + 1] ?? '')) addNames((i += 1), lines[i], false);
            continue;
        }
        const without = WITHOUT.exec(splitRow(line).name);
        const tail = EXCLUSION_TAIL.exec(line)?.[1] ?? (without && COVER_WORD.test(line) ? (without[1] ?? without[2]) : undefined);
        if (tail) {
            addNames(i, tail, false);
            continue;
        }
        const heading = tableColumns(line);
        if (heading) {
            columns = heading;
            otherLines = 0;
            usedLines.add(i);
            continue;
        }
        if (PREMIUM_HEAD.test(line) && !/\d/.test(line)) {
            inPremiumList = true;
            listed = undefined;
            columns = null;
            continue;
        }
        if (inPremiumList) {
            const name = premiumListName(line);
            const product = name ? null : PRODUCT.exec(line)?.[1].replace(/\s+/g, ' ');
            if (product) {
                usedLines.add(i);
                const details: string[] = [];
                while (details.length < MAX_DETAILS && lines[i + 1] && !END_OF_PRODUCT.test(lines[i + 1]) && !PRODUCT.test(lines[i + 1]) && !premiumListName(lines[i + 1])) {
                    details.push(lines[(i += 1)].replace(/\s+/g, ' '));
                    usedLines.add(i);
                }
                const [what, ...rest] = details;
                add(i, { name: (what ? `${product}: ${what}` : product).slice(0, MAX_NAME_CHARS), covered: true, limitMinor: null, deductibleMinor: null, currency: null });
                if (rest.length > 0) shares.push(`${product}: ${rest.join(', ')}`);
                listed = undefined;
                continue;
            }
            const limit = AT_MOST.exec(line);
            if (/^total\b/i.test(line)) inPremiumList = false;
            if (name) {
                add(i, { name, covered: true, limitMinor: null, deductibleMinor: null, currency: null });
                listed = items.find((o) => o.covered && o.name === name);
            } else if (NO_ACCIDENT.test(line)) {
                addNames(i, 'Unfall (KVG)', false);
            } else if (limit && listed && listed.limitMinor === null) {
                const { minor, currency } = toCell(limit[1]);
                Object.assign(listed, { limitMinor: minor, currency });
                usedLines.add(i);
            } else if (listed && SHARE.test(line)) {
                shares.push(`${listed.name}: ${line.replace(/\s*%/, ' %').replace(/\s+/g, ' ').replace(/[\s,;.]+$/, '')}`);
                usedLines.add(i);
            } else if (listed && listed.deductibleMinor === null && YEARLY_DEDUCTIBLE.test(line)) {
                const amounts = line.match(MONEY) ?? [];
                if (amounts.length === 1) {
                    const { minor, currency } = toCell(amounts[0]);
                    Object.assign(listed, { deductibleMinor: minor, currency });
                }
            }
            continue;
        }
        const list = COVERED_LIST.exec(line);
        if (list && !/\d/.test(list[1])) {
            addNames(i, list[1], true);
            continue;
        }
        const row = columns && labelsOn(line).length === 0 ? readTableRow(line, columns) : null;
        if (row) {
            otherLines = 0;
            add(i, row);
            continue;
        }
        // One line in between can be a subheading. A total or two other lines end the table.
        otherLines += 1;
        if (otherLines > 1 || NOT_A_COVER.test(line)) columns = null;
        const single = readSingleLine(line);
        if (single) add(i, single);
    }
    return { items, usedLines, shares };
}
