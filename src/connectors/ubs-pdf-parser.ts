import { createHash } from 'node:crypto';
import { checkRunningBalance } from '../cobol/balance.ts';
import { bankFromIban } from '../domain/swiss-banks.ts';
import { normalizeIban, validateIbanMod97 } from '../domain/swiss-validators.ts';
import type { BankBalance, Currency, NormalizedTransaction, ParsedStatement } from '../domain/types.ts';

const REF_PREFIX = 'UBSPDF-';
/** Entries read from a PDF give way to those from the bank's own CAMT.053 file. */
export const isFromPdf = (tx: NormalizedTransaction) => tx.acctSvcrRef.startsWith(REF_PREFIX);

const DATE = String.raw`(\d{2}\.\d{2}\.(?:\d{4}|\d{2}))`;
const AMOUNT = String.raw`(-?(?:\d{1,3}(?:[ '’]\d{3})+|\d+)\.\d{2})`;
const TITLE = /\b(?:account statement|kontoauszug)\b/i;
const PERIOD = /(\d{2}\.\d{2}\.\d{4})\s*[-–]\s*(\d{2}\.\d{2}\.\d{4})/;
const IBAN = /\bIBAN:?\s+(CH\d{2}(?: ?[0-9A-Z]{4}){4} ?[0-9A-Z])\b/;
const HEADING = /^\s*(?:Date|Datum)\s+Information/i;
const DEBITS = /\b(?:Debits?|Belastung(?:en)?)\b/i;
const CREDITS = /\b(?:Credits?|Gutschrift(?:en)?)\b/i;
const OPENING = new RegExp(String.raw`^\s*${DATE}\s+(?:Opening balance|Anfangssaldo)\s+${AMOUNT}\s*$`, 'i');
const CLOSING = new RegExp(String.raw`^\s*${DATE}\s+(?:Closing balance|Schlusssaldo)\s+${AMOUNT}\s*$`, 'i');
const ENTRY = new RegExp(String.raw`^\s*${DATE}\s+(\S.*?)\s{2,}${AMOUNT}\s{2,}${DATE}(?:\s{2,}${AMOUNT})?\s*$`);
const STARTS_WITH_DATE = new RegExp(String.raw`^(\s*)${DATE}\s+(?![-–])\S`);
const TOTAL = /^\s*(?:Turnover total|Umsatztotal)\b/i;
/** Details may be indented a little differently from the title above them. */
const COLUMN_TOLERANCE = 3;

/** Entries that name no other side: cash, own cards and bank fees. */
const NO_PARTNER = /withdrawal|payment to card|service prices?|bezug|zahlung an karte|dienstleistungspreis/i;
/** Card numbers, phone numbers, account numbers and amounts. */
const NOT_A_NAME = /^[\dX*\s/.,:+'-]+$|^TWINT-ACC|^AMOUNT\b|^BETRAG\b/i;

export interface UbsHeader {
    iban: string;
    currency: Currency;
    /** The last day of the statement. */
    until: string;
}

interface Entry {
    bookingDate: string;
    valueDate: string;
    title: string;
    details: string[];
    /** Signed as the columns say, or null if they do not say. */
    byColumn: bigint | null;
    amountMinor: bigint;
    balanceMinor: bigint | null;
    titleColumn: number;
}

function toIsoDate(raw: string): string | null {
    const [day, month, year] = raw.split('.');
    const iso = `${year.length === 2 ? `20${year}` : year}-${month}-${day}`;
    const parsed = new Date(`${iso}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso ? iso : null;
}

const toMinor = (raw: string) => BigInt(raw.replace(/[^\d-]/g, ''));

/** Recognises an account statement from UBS, or gives null for every other document. */
export function readUbsHeader(text: string): UbsHeader | null {
    if (!/UBS Switzerland AG/i.test(text) || !TITLE.test(text)) return null;
    const lines = text.split(/\r?\n/);
    if (!lines.some((l) => OPENING.test(l))) return null;
    const ibanLine = lines.findIndex((l) => IBAN.test(l));
    if (ibanLine < 0) return null;
    const iban = normalizeIban(IBAN.exec(lines[ibanLine])![1]);
    if (!validateIbanMod97(iban) || bankFromIban(iban) !== 'ubs') return null;
    // The currency is part of the account name, just above the number.
    const currency = lines.slice(Math.max(0, ibanLine - 3), ibanLine + 1).join(' ').match(/\b(?:CHF|EUR|USD)\b/g)?.at(-1);
    const period = PERIOD.exec(text);
    const until = period && toIsoDate(period[2]);
    return currency && until ? { iban, currency: currency as Currency, until } : null;
}

function partnerName({ title, details }: Entry): string {
    if (NO_PARTNER.test(title)) return title;
    const name = details.find((line) => !NOT_A_NAME.test(line));
    return name?.replace(/\*\*.*$/, '').replace(/[\s,;]+$/, '') || title;
}

/** All entries between the opening and the closing balance, or null if a line cannot be read. */
function readTable(lines: readonly string[]) {
    let opening: { date: string; minor: bigint } | null = null;
    let closing: { date: string; minor: bigint } | null = null;
    let columns: { debit: number; credit: number } | null = null;
    let dateColumn = 0;
    let current: Entry | null = null;
    const entries: Entry[] = [];
    for (const line of lines) {
        if (HEADING.test(line)) {
            const [debit, credit] = [DEBITS.exec(line), CREDITS.exec(line)];
            columns = debit && credit ? { debit: debit.index + debit[0].length, credit: credit.index + credit[0].length } : null;
            dateColumn = line.search(/\S/);
            current = null;
            continue;
        }
        const edge = OPENING.exec(line) ?? CLOSING.exec(line);
        if (edge) {
            const date = toIsoDate(edge[1]);
            const isOpening = OPENING.test(line);
            // More than one account, or not in the order of time.
            if (!date || (isOpening ? opening : closing) || (!isOpening && !opening)) return null;
            if (isOpening) opening = { date, minor: toMinor(edge[2]) };
            else closing = { date, minor: toMinor(edge[2]) };
            current = null;
            continue;
        }
        if (!opening || closing) continue;
        const entry = ENTRY.exec(line);
        if (entry) {
            const [, booked, title, amount, value, balance] = entry;
            const [bookingDate, valueDate] = [toIsoDate(booked), toIsoDate(value)];
            if (!bookingDate || !valueDate) return null;
            const amountMinor = toMinor(amount);
            const titleColumn = line.indexOf(title);
            const end = line.indexOf(amount, titleColumn + title.length) + amount.length;
            const isDebit = columns && Math.abs(end - columns.debit) < Math.abs(end - columns.credit);
            current = {
                bookingDate, valueDate, title, details: [], amountMinor, titleColumn,
                byColumn: columns && (isDebit ? -amountMinor : amountMinor),
                balanceMinor: balance === undefined ? null : toMinor(balance),
            };
            entries.push(current);
            continue;
        }
        const dated = STARTS_WITH_DATE.exec(line);
        if (dated && Math.abs(dated[1].length - dateColumn) <= COLUMN_TOLERANCE) return null;
        if (TOTAL.test(line)) current = null;
        if (current && line.trim() && Math.abs(line.search(/\S/) - current.titleColumn) <= COLUMN_TOLERANCE) {
            current.details.push(line.trim().replace(/\s+/g, ' '));
        }
    }
    return opening && closing ? { opening, closing, entries } : null;
}

/** The signed amounts, or null if an entry fits neither direction. The printed balances decide, not the columns. */
function signAmounts(openingMinor: bigint, entries: readonly Entry[]): Array<{ amountMinor: bigint; balanceMinor: bigint }> | null {
    const rows: Array<{ amountMinor: bigint; balanceMinor: bigint }> = [];
    let balance = openingMinor;
    for (const { amountMinor, balanceMinor, byColumn } of entries) {
        const change = balanceMinor === null ? byColumn : balanceMinor - balance;
        const fits = change === amountMinor || change === -amountMinor;
        // After entries without a balance, the columns have to agree with the next one printed.
        const signed = fits ? change : byColumn;
        if (signed === null) return null;
        balance = balanceMinor ?? balance + signed;
        rows.push({ amountMinor: signed, balanceMinor: balance });
    }
    return rows;
}

/**
 * Reads the account statement that UBS offers as a PDF, from its text. Gives
 * null for other documents, and also when one line cannot be read or the
 * balances do not add up, so a payment is never missing without notice.
 */
export function parseUbsStatement(text: string, sourceFile: string, fileSha256: string): ParsedStatement | null {
    const header = readUbsHeader(text);
    const table = header && readTable(text.split(/\r?\n/).map((l) => l.replace(/^\f/, '')));
    if (!header || !table) return null;
    const { iban, currency } = header;
    const { opening, closing, entries } = table;
    const rows = signAmounts(opening.minor, entries);
    if (!rows) return null;
    const check = checkRunningBalance([{ amountMinor: 0n, balanceMinor: opening.minor }, ...rows]);
    if (check.firstBreak !== null || check.closingMinor !== closing.minor) return null;

    const seen = new Map<string, number>();
    const transactions = entries.flatMap((entry, i): NormalizedTransaction[] => {
        const { amountMinor: signed, balanceMinor } = rows[i];
        if (signed === 0n) return [];
        const key = [iban, entry.bookingDate, signed, balanceMinor].join('|');
        const nth = (seen.get(key) ?? 0) + 1;
        seen.set(key, nth);
        const hash = createHash('sha256').update(key).digest('hex').slice(0, 20).toUpperCase();
        return [{
            bankId: 'ubs',
            accountIban: iban,
            bookingStatus: 'BOOKED',
            creditDebit: signed < 0n ? 'DBIT' : 'CRDT',
            currency,
            amountMinor: signed < 0n ? -signed : signed,
            bookingDate: entry.bookingDate,
            valueDate: entry.valueDate,
            acctSvcrRef: `${REF_PREFIX}${hash}${nth > 1 ? `-${nth}` : ''}`,
            ntryRef: null,
            counterpartyName: partnerName(entry),
            counterpartyIban: null,
            qrReference: null,
            qrReferenceType: null,
            qrReferenceValid: null,
            remittanceInfo: [entry.title, ...entry.details].join(', '),
            sourceFile,
        }];
    });
    const balance = (kind: BankBalance['kind'], { date, minor }: { date: string; minor: bigint }): BankBalance => ({
        kind, creditDebit: minor < 0n ? 'DBIT' : 'CRDT', currency, signedMinor: minor, date,
    });
    return {
        bankId: 'ubs',
        statementId: `UBS-${fileSha256.slice(0, 12)}`,
        accountIban: iban,
        currency,
        openingBalance: balance('OPBD', opening),
        closingBalance: balance('CLBD', closing),
        transactions,
        sourceFile,
        fileSha256,
        sourceType: 'document_upload',
    };
}
