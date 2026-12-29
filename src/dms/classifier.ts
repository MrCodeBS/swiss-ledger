import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { readUbsHeader } from '../connectors/ubs-pdf-parser.ts';
import { validateQrrReference } from '../domain/qr-mod10.ts';
import { normalizeIban, validateIbanMod97 } from '../domain/swiss-validators.ts';
import type { Currency } from '../domain/types.ts';
import {
    containsAny,
    foldAscii,
    KNOWN_SENDERS,
    type KnownSender,
    scoreCategory,
    TAG_RULES,
    toCorpus,
    toCorpusWords,
} from './classification-rules.ts';
import { findEmbeddedQrBillPayload } from './extractor.ts';
import { parseSwissQrBillPayload } from './qr-bill-parser.ts';
import { DMS_DOC_TYPES, type DmsDocType, type GuessedField } from './vault.ts';

export interface ClassifiedDocument {
    docType: DmsDocType;
    correspondent: string;
    date: string;
    currency: Currency;
    amountMinor: bigint;
    qrrReference: string | null;
    iban: string | null;
    tags: string[];
    excerpt: string | null;
    /** Details that were not in the document. */
    guessed: GuessedField[];
    engine: 'gnucobol' | 'ts-fallback';
}

/** Text beyond this is stored in the original file but not analysed. */
const MAX_ANALYSED_CHARS = 200_000;
/** Must stay below WS-CORPUS in doc_classify.cbl so both engines see the same words. */
const MAX_CORPUS_CHARS = 30_000;
const MAX_FILENAME_CHARS = 120;
const COBOL_LINE_CHARS = 240;

const GERMAN_MONTHS = [
    'januar', 'februar', 'maerz', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'dezember',
];

function slugifySegment(value: string): string {
    const cleaned = foldAscii(value).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
    return cleaned || 'Document';
}

export function buildSortedArchivePath(
    date: string,
    docType: DmsDocType,
    correspondent: string,
    asn: number,
    originalFilename: string,
): string {
    const year = /^\d{4}/.test(date) ? date.slice(0, 4) : new Date().toISOString().slice(0, 4);
    const iso = isValidIsoDate(date) ? date : `${year}-01-01`;
    const slug = slugifySegment(correspondent);
    const asnPad = asn.toString().padStart(6, '0');
    const extRaw = extname(originalFilename).toLowerCase().replace(/[^a-z0-9.]/g, '');
    const ext = extRaw && extRaw.length <= 6 ? extRaw : '.pdf';
    return `${year}/${docType}/${iso}_${slug}_ASN${asnPad}${ext}`;
}

/** True only for real calendar dates in YYYY-MM-DD form. */
export function isValidIsoDate(value: string): boolean {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function findDate(combined: string): string | null {
    // Digit lookarounds rather than \b: "_" counts as a word character, so \b
    // would miss dates in names such as Rechnung_2026-03-31.pdf.
    for (const m of combined.matchAll(/(?<!\d)20\d{2}-\d{2}-\d{2}(?!\d)/g)) {
        if (isValidIsoDate(m[0])) return m[0];
    }

    for (const m of combined.matchAll(/(?<![\d.])(\d{1,2})\.\s?(\d{1,2})\.\s?(20\d{2})(?!\d)/g)) {
        const iso = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
        if (isValidIsoDate(iso)) return iso;
    }

    for (const m of combined.matchAll(/(?<!\d)(\d{1,2})\.\s?(\p{L}{3,9})\s(20\d{2})(?!\d)/gu)) {
        const name = foldAscii(m[2]).toLowerCase();
        const month = GERMAN_MONTHS.indexOf(name === 'marz' ? 'maerz' : name) + 1;
        const iso = `${m[3]}-${String(month).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
        if (isValidIsoDate(iso)) return iso;
    }

    const ym = /(?<!\d)(20\d{2})-(0[1-9]|1[0-2])(?!\d|-\d)/.exec(combined);
    if (ym) return `${ym[1]}-${ym[2]}-01`;

    return null;
}

const BIRTH_DATE =
    /(?:\bgeb\.|\bgeboren(?:\s+am)?|geburtsdatum|\bborn(?:\s+on)?|date of birth|\b(?:ahv[-\s]?(?:nr|nummer)|n[or°]?\.?\s?avs)\.?(?:[\s:]*756[.\d]{10,13})?)[\s:]*(?:\d{4}-\d{2}-\d{2}|\d{1,2}\.\s?(?:\d{1,2}\.|\p{L}{3,9})\s?\d{4})/giu;

function detectDate(combined: string): string | null {
    return findDate(combined.replace(BIRTH_DATE, ' '));
}

const CURRENCY = String.raw`(?<![A-Za-z])(?:CHF|EUR|USD|S?Fr\.|€)`;
// Grouped (1'234.50, 1,234.50, 1.234,50), plain (1234.50) or round (420.-).
const amountPattern = (separators: string): string =>
    String.raw`(?:\d{1,3}(?:[${separators}]\d{3}){1,4}(?:[.,]\d{2})?|\d{1,13}[.,]\d{2}|\d{1,13}(?=\.[-–—]))(?![.,'’]?\d|\s?%)`;
const GROUPING = String.raw`'’.,\u00a0\u202f`;
const PREFIXED_AMOUNT = new RegExp(`(${CURRENCY})\\s{0,3}(${amountPattern(`${GROUPING} `)})`, 'gi');
const SUFFIXED_AMOUNT = new RegExp(`(?<![\\d.,'’])(${amountPattern(GROUPING)})(?:\\.[-–—])?\\s{0,3}(${CURRENCY})`, 'gi');
const BARE_AMOUNT = new RegExp(`(?<![\\d.,'’])(${amountPattern(GROUPING)})`, 'g');

const FINAL_TOTAL =
    /zu bezahlen|zahlbetrag|rechnungsbetrag|rechnungstotal|gesamtbetrag|gesamttotal|endbetrag|\btotal\s+inkl|amount due|total due|grand total|montant total|total à payer|nettolohn|auszahlung/i;
const ANY_TOTAL = /\btotal\b|\bsumme\b|\bbetrag\b/i;
const NOT_FINAL_TOTAL = /zwischen|sub-?total|exkl|excl|\bohne\b|\bnetto\b|rabatt|(?:mwst|vat)[-\s]*(?:total|betrag)/i;

const PREMIUM_LINE = /prämie|\bpremium\b/i;
const INSURED_SUM = /versicherungssumme|deckungssumme|sum insured|insured sum/i;

interface Money {
    currency: Currency;
    amountMinor: bigint;
}

function toCurrency(raw: string): Currency {
    const upper = raw.toUpperCase();
    if (upper === 'EUR' || upper === '€') return 'EUR';
    return upper === 'USD' ? 'USD' : 'CHF';
}

function amountToMinor(raw: string): bigint {
    const cents = /[.,](\d{2})$/.exec(raw);
    const whole = (cents ? raw.slice(0, -3) : raw).replace(/\D/g, '');
    return BigInt(whole) * 100n + BigInt(cents ? cents[1] : '0');
}

export function moneyIn(text: string): Array<Money & { index: number }> {
    const found = [
        ...Array.from(text.matchAll(PREFIXED_AMOUNT), (m) => ({ ccy: m[1], raw: m[2], index: m.index })),
        ...Array.from(text.matchAll(SUFFIXED_AMOUNT), (m) => ({ ccy: m[2], raw: m[1], index: m.index })),
    ];
    return found
        .map((f) => ({ currency: toCurrency(f.ccy), amountMinor: amountToMinor(f.raw), index: f.index }))
        .sort((a, b) => a.index - b.index);
}

/** The last amount on a line, preferring one written with its currency. */
export function amountOnLine(line: string, fallbackCurrency: Currency): Money | undefined {
    const tagged = moneyIn(line).at(-1);
    if (tagged) return tagged;
    const bare = Array.from(line.matchAll(BARE_AMOUNT)).at(-1);
    return bare ? { currency: fallbackCurrency, amountMinor: amountToMinor(bare[1]) } : undefined;
}

function mentionedCurrency(text: string): Currency {
    const mentioned = new RegExp(CURRENCY, 'i').exec(text);
    return mentioned ? toCurrency(mentioned[0]) : 'CHF';
}

/** The amount on a "total" line. */
export function detectTotal(text: string): Money | undefined {
    const fallbackCurrency = mentionedCurrency(text);

    const lines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    const amountOn = (line: string | undefined): Money | undefined =>
        line ? amountOnLine(line, fallbackCurrency) : undefined;

    for (const label of [FINAL_TOTAL, ANY_TOTAL]) {
        for (let i = lines.length - 1; i >= 0; i -= 1) {
            if (!label.test(lines[i]) || NOT_FINAL_TOTAL.test(lines[i])) continue;
            // PDFs often put the label and its amount on separate lines.
            const next = /^\D{0,6}\d/.test(lines[i + 1] ?? '') ? lines[i + 1] : undefined;
            const money = amountOn(lines[i]) ?? amountOn(next);
            if (money) return { currency: money.currency, amountMinor: money.amountMinor };
        }
    }
    return undefined;
}

/** Prefers the amount on a "total" line; otherwise takes the largest amount. */
export function detectAmount(text: string): Money {
    const total = detectTotal(text);
    if (total) return total;

    let best: Money = { currency: mentionedCurrency(text), amountMinor: 0n };
    if (INSURED_SUM.test(text)) {
        // The largest amount in a policy is what it insures, not what it costs.
        const premiums = text.split(/\r?\n/).filter((l) => PREMIUM_LINE.test(l) && !INSURED_SUM.test(l));
        return premiums.map((l) => amountOnLine(l, best.currency)).find((m) => m !== undefined) ?? best;
    }
    for (const m of moneyIn(text)) {
        if (m.amountMinor > best.amountMinor) best = { currency: m.currency, amountMinor: m.amountMinor };
    }
    return best;
}

export function detectIban(text: string): string | null {
    for (const m of text.matchAll(/\b([A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,3})?)\b/g)) {
        const candidate = normalizeIban(m[1]);
        if (validateIbanMod97(candidate)) {
            return candidate;
        }
    }
    return null;
}

function detectQrr(text: string): string | null {
    for (const m of text.matchAll(/\b(\d{2}\s?\d{5}\s?\d{5}\s?\d{5}\s?\d{5}\s?\d{5}|\d{27})\b/g)) {
        const compact = m[1].replace(/\s+/g, '');
        if (validateQrrReference(compact).valid) {
            return compact;
        }
    }
    return null;
}

/** The sender's name when the document itself doesn't say. */
export function cleanFilenameStem(filename: string): string {
    const base = filename.replace(/\.[^.]+$/, '');
    const spaced = base.replace(/[_-]+/g, ' ').replace(/\b20\d{2}(?:\s\d{2}(?:\s\d{2})?)?\b/g, '').trim();
    if (!spaced) return 'Unknown Sender';
    return spaced
        .split(/\s+/)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ')
        .slice(0, 32);
}

const PAYMENT_DETAILS = /bankverbindung|\biban\b|\bbic\b|\bswift\b|\bkonto(?:nummer|inhaber|-nr)?\b|zahlbar an|zugunsten|einzahlung/i;
const ORGANISATION = /\b(AG|GmbH|SA|Sàrl|Genossenschaft|Amt|Bank|Stiftung|Verein)\b/;
const LETTERHEAD_LINES = 12;
const ISSUED_BY = /(?:ausgestellt von|ausgestellt durch|verliehen von|verliehen durch|issued by|awarded by|délivré par)[\s:]+(\S.*)/i;
const TITLE_BEFORE_NAME =
    /^(?:(?:Statuten|Gründungsprotokoll|Gründungsurkunde|Protokoll|Handelsregisterauszug|Auszug|Diplom|Zertifikat|Zeugnis|Arbeitszeugnis)\s+)?(?:(?:der|die|des|das|von|vom)\s+)?/;
const INSTITUTION =
    /(?:schule|universität|akademie|institut|notariat|handelsregisteramt|grundbuchamt|zivilstandsamt|konkursamt)(?!\p{L})|\b(?:university|academy|college|institute|école|université)\b/iu;
const SMALL_WORDS = new Set(['für', 'und', 'der', 'die', 'des', 'am', 'im', 'in', 'of', 'for', 'and', 'the', 'de', 'la', 'du', 'et']);

/** "Statuten der Muster GmbH mit Sitz in Bern" becomes "Muster GmbH". */
function toSenderName(line: string): string {
    const name = line
        .replace(TITLE_BEFORE_NAME, '')
        .replace(/(?:,|\s+mit Sitz\s|\s+(?:am|on|den|le)\s+\d).*$/i, '')
        .replace(/[.:;\s]+$/, '');
    return (name.length >= 4 ? name : line).slice(0, 32).trim();
}

/** A school or an office on a line of its own, not a sentence that mentions one. */
function isInstitution(line: string): boolean {
    const words = toSenderName(line).split(/\s+/);
    return INSTITUTION.test(line) && !line.includes(':') && words.length <= 6 && words.every((w) => /^[\p{Lu}\d&(–-]/u.test(w) || SMALL_WORDS.has(w));
}

function findKnownSender(text: string): KnownSender | undefined {
    const corpus = toCorpus(toCorpusWords(text));
    return KNOWN_SENDERS.find((s) => containsAny(corpus, s.keywords));
}

interface Sender {
    name: string;
    defaultType?: DmsDocType;
    guessed?: boolean;
}

const CV_TITLE = /(?<!\p{L})(?:lebenslauf|curriculum[\s_-]+vitae|cv)(?!\p{L})/iu;

function detectSender(text: string, filename: string): Sender {
    // The companies in a CV are former employers, not the sender.
    const isCv = CV_TITLE.test(filename) || text.split(/\r?\n/).filter((l) => l.trim()).slice(0, LETTERHEAD_LINES).some((l) => l.trim().length <= 48 && CV_TITLE.test(l));
    if (isCv) return { name: cleanFilenameStem(filename.replace(CV_TITLE, ' ')), guessed: true };

    const corrHeader = /^correspondent[ \t]*:[ \t]*(\S.*)$/im.exec(text);
    if (corrHeader) {
        return { name: corrHeader[1].trim().slice(0, 32) };
    }

    const fromHeader = /^from[ \t]*:[ \t]*"?([^"<\r\n]+)/im.exec(text);
    if (fromHeader?.[1].trim() && !fromHeader[1].includes('@')) {
        return { name: fromHeader[1].trim().slice(0, 32) };
    }

    const issuedBy = ISSUED_BY.exec(text);
    if (issuedBy) {
        const known = findKnownSender(issuedBy[1]);
        const name = toSenderName(issuedBy[1].trim());
        if (known) return known;
        if (/^[\p{Lu}\d]/u.test(name)) return { name };
    }

    // The issuer is named before its payment details, so read top-down and skip
    // bank lines (and the bank name that follows a bare "Bankverbindung:").
    const lines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    const candidates = lines.filter(
        (l, i) => !PAYMENT_DETAILS.test(l) && !(i > 0 && PAYMENT_DETAILS.test(lines[i - 1]) && lines[i - 1].endsWith(':')),
    );
    const scan = (part: readonly string[]): Sender | undefined => {
        for (const line of part) {
            const known = findKnownSender(line);
            if (known) return known;
            if (line.length >= 4 && line.length <= 80 && isInstitution(line)) return { name: toSenderName(line) };
            if (line.length >= 4 && toSenderName(line).length <= 48 && line.length <= 80 && ORGANISATION.test(line)) return { name: toSenderName(line) };
        }
        return undefined;
    };

    const knownInName = findKnownSender(filename);
    const fromFilename = knownInName && { ...knownInName, guessed: lines.length === 0 };
    // A company named further down can be anyone, so that is only a guess.
    const mentioned = scan(candidates.slice(LETTERHEAD_LINES));
    return (
        scan(candidates.slice(0, LETTERHEAD_LINES)) ??
        fromFilename ??
        (mentioned && { ...mentioned, guessed: true }) ?? { name: cleanFilenameStem(filename), guessed: true }
    );
}

function buildAutoTags(corpus: string, date: string, docType: DmsDocType, hasQrr: boolean): string[] {
    const tags = [date.slice(0, 4), docType.toLowerCase().replaceAll('_', '-')];
    if (hasQrr) tags.push('qr-bill');
    for (const rule of TAG_RULES) {
        if (containsAny(corpus, rule.keywords)) tags.push(rule.tag);
    }
    return tags;
}

function resolveDocClassifyBinary(): string | null {
    const dir = process.env.COBOL_BIN_DIR;
    if (!dir) {
        return null;
    }
    const candidate = join(dir, process.platform === 'win32' ? 'doc_classify.exe' : 'doc_classify');
    return existsSync(candidate) ? candidate : null;
}

/** Builds the stdin protocol of doc_classify.cbl from already normalized words. */
export function buildDocClassifyInput(
    filenameWords: string,
    textWords: readonly string[],
    date: string,
    qrrReference: string | null,
    hint: DmsDocType | undefined,
): string {
    const lines = [`DATE|${date}`];
    if (filenameWords) lines.push(`FILENAME|${filenameWords}`);
    if (qrrReference) lines.push(`QRR|${qrrReference}`);
    if (hint) lines.push(`HINT|${hint}`);
    let line = '';
    for (const word of textWords) {
        if (line && line.length + 1 + word.length > COBOL_LINE_CHARS) {
            lines.push(line);
            line = '';
        }
        line = line ? `${line} ${word}` : word;
    }
    if (line) lines.push(line);
    return `${lines.join('\n')}\n`;
}

function classifyWithCobolBinary(input: string): { docType: DmsDocType; tags: string[] } | null {
    const bin = resolveDocClassifyBinary();
    if (!bin) {
        return null;
    }

    const res = spawnSync(bin, [], { input, encoding: 'utf8', timeout: 10_000 });
    if (res.error !== undefined || res.status !== 0 || !res.stdout) {
        return null;
    }

    const kv: Record<string, string> = {};
    for (const line of res.stdout.split(/\r?\n/)) {
        const eq = line.indexOf('=');
        if (eq > 0) {
            kv[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
        }
    }

    const category = kv.CATEGORY ?? '';
    if (!(DMS_DOC_TYPES as readonly string[]).includes(category)) {
        return null;
    }

    return { docType: category as DmsDocType, tags: (kv.TAGS ?? '').split(',').map((t) => t.trim()).filter(Boolean) };
}

/**
 * Classifies an uploaded Swiss/DACH letter, invoice, receipt, or PDF. Category
 * and tags come from the GnuCOBOL doc_classify binary, or from the same rule
 * table in TypeScript when the binary is unavailable. Sender, date and amount
 * depend on document layout and are always detected here.
 */
export function classifyAndExtractDocument(input: {
    filename: string;
    text: string;
    rawBytes: Buffer;
}): ClassifiedDocument {
    const { filename } = input;
    const text = input.text.slice(0, MAX_ANALYSED_CHARS);
    const account = readUbsHeader(text);
    const embeddedSpc = findEmbeddedQrBillPayload(input.text);

    let qrIban: string | null = null;
    let qrQrr: string | null = null;
    let qrCurrency: Currency | null = null;
    let qrAmountMinor: bigint | null = null;
    let qrCreditor: string | null = null;

    if (embeddedSpc) {
        try {
            const parsedQr = parseSwissQrBillPayload(embeddedSpc);
            qrIban = parsedQr.iban;
            qrQrr = parsedQr.referenceType === 'QRR' ? parsedQr.reference : null;
            qrCurrency = parsedQr.currency;
            qrAmountMinor = parsedQr.amountMinor;
            qrCreditor = parsedQr.creditorName || null;
        } catch {
            // Fall through to text heuristics if SPC block is partial.
        }
    }

    const foundDate = account?.until ?? detectDate(`${filename}\n${text}`);
    const date = foundDate ?? new Date().toISOString().slice(0, 10);
    // The totals on an account statement are not an amount to pay.
    const detectedMoney = account ? { currency: account.currency, amountMinor: 0n } : detectAmount(text);
    const currency = qrCurrency ?? detectedMoney.currency;
    const amountMinor = qrAmountMinor !== null && qrAmountMinor > 0n ? qrAmountMinor : detectedMoney.amountMinor;
    const qrrReference = qrQrr ?? detectQrr(text);
    const iban = qrIban ?? account?.iban ?? detectIban(text);

    const firstLines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .slice(0, 6)
        .join(' ');
    const excerpt = firstLines ? firstLines.slice(0, 280) : null;

    const sender: Sender = account ? { name: 'UBS Switzerland AG', defaultType: 'BANK_STMT' } : qrCreditor ? { name: qrCreditor.slice(0, 32) } : detectSender(text, filename);
    const guessed: GuessedField[] = [];
    if (sender.guessed) guessed.push('sender');
    if (!foundDate) guessed.push('date');
    // A decoded QR-bill is a bill even when no keyword says so.
    const hint = qrAmountMinor !== null ? 'INVOICE' : sender.defaultType;

    const filenameWords = toCorpusWords(filename.replace(/\.[^.]+$/, '')).join(' ').slice(0, MAX_FILENAME_CHARS).trim();
    const textWords: string[] = [];
    let corpusChars = filenameWords.length;
    for (const word of toCorpusWords(text)) {
        corpusChars += word.length + 1;
        if (corpusChars > MAX_CORPUS_CHARS) break;
        textWords.push(word);
    }

    const cobol = classifyWithCobolBinary(buildDocClassifyInput(filenameWords, textWords, date, qrrReference, hint));
    const corpus = toCorpus([...filenameWords.split(' ').filter(Boolean), ...textWords]);
    const docType = account ? 'BANK_STMT' : (cobol?.docType ?? scoreCategory(corpus, hint));

    return {
        docType,
        correspondent: sender.name,
        date,
        currency,
        amountMinor,
        qrrReference,
        iban,
        tags: (!account && cobol?.tags) || buildAutoTags(corpus, date, docType, Boolean(qrrReference)),
        excerpt,
        guessed,
        engine: cobol ? 'gnucobol' : 'ts-fallback',
    };
}
