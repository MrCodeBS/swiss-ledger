import { readUbsHeader } from '../connectors/ubs-pdf-parser.ts';
import { isValidIsoDate } from '../dms/classifier.ts';
import type { Currency } from '../domain/types.ts';

export interface CardCharge {
    date: string;
    name: string;
    currency: Currency;
    amountMinor: bigint;
}

const CARD_STATEMENT = /viseca|swisscard|cembra|cornèr|cornercard|kartenabrechnung|kreditkartenrechnung|(?:credit )?card statement|\b\d{4} ?(?:\d{2})?(?:XX|\*\*)/i;
const NOT_A_CHARGE = /saldo|übertrag|\btotal\b|zahlung|vielen dank|your payment|thank you|payment received|gutschrift|balance/i;
const STARTS_WITH_DATE = /^\s*(\d{2})\.(\d{2})\.(\d{4}|\d{2})(?!\d)\s*/;
/** The amount at the end, with the sign that marks money coming back. */
const LAST_AMOUNT = /(?:^|\s)(?:(CHF|EUR|USD)\s+)?([-+]\s?)?(\d{1,3}(?:['’]\d{3})+|\d+)\.(\d{2})(\s?[-+]|\s+CR)?\s*$/;
const FOREIGN_AMOUNT = /\s+(?:[A-Z]{3}\s+[\d'’]+\.\d{2}|[\d'’]+\.\d{2}\s+[A-Z]{3})\s*$/;
/** A cell with only a currency, an amount or a sign. */
const AMOUNT_CELL = /^\s*(?:[A-Z]{3}|(?:[A-Z]{3}\s+)?[-+]?\s?[\d'’]+\.\d{2}(?:\s?[-+])?|[-+]|CR)\s*$/;
/** An entry never has more cells than this. */
const MAX_CELLS = 10;

/** One line per entry, also when the PDF has every cell on its own line. */
function entryLines(text: string): string[] {
    const lines = text.normalize('NFC').split(/\r?\n/);
    const entries: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
        if (!STARTS_WITH_DATE.test(lines[i])) continue;
        let entry = lines[i];
        for (let cells = 1; cells < MAX_CELLS && i + 1 < lines.length; cells += 1) {
            const next = lines[i + 1];
            const complete = LAST_AMOUNT.test(entry);
            const onlyDate = entry.replace(STARTS_WITH_DATE, '') === '';
            if (complete ? !AMOUNT_CELL.test(next) : STARTS_WITH_DATE.test(next) && !onlyDate) break;
            entry += ` ${next.trim()}`;
            i += 1;
        }
        entries.push(entry);
    }
    return entries;
}

/** What was paid with the card on one statement. Payments to the card company and refunds are left out. */
export function cardCharges(text: string): CardCharge[] {
    // An account statement lists card numbers too, but its entries are already in the account.
    if (!CARD_STATEMENT.test(text) || readUbsHeader(text)) return [];
    const charges: CardCharge[] = [];
    for (const entry of entryLines(text)) {
        const [, day, month, year] = STARTS_WITH_DATE.exec(entry)!;
        const date = `${year.length === 2 ? `20${year}` : year}-${month}-${day}`;
        const rest = entry.replace(STARTS_WITH_DATE, '').replace(STARTS_WITH_DATE, '');
        const amount = LAST_AMOUNT.exec(rest);
        if (!amount || amount[2] || amount[5] || NOT_A_CHARGE.test(rest) || !isValidIsoDate(date)) continue;
        const name = rest.slice(0, amount.index).replace(FOREIGN_AMOUNT, '').replace(/\s+/g, ' ').trim();
        const amountMinor = BigInt(amount[3].replace(/\D/g, '') + amount[4]);
        if (name && amountMinor > 0n) charges.push({ date, name, currency: (amount[1] ?? 'CHF') as Currency, amountMinor });
    }
    return charges;
}

export interface CardStatement {
    asn: number;
    text: string;
}

/** The charges of all statements. The same statement can be there as a PDF and as a scan. */
export function chargesOnce(documents: readonly CardStatement[]): Array<CardCharge & { asn: number }> {
    const counted = new Map<string, number>();
    const charges: Array<CardCharge & { asn: number }> = [];
    for (const { asn, text } of documents) {
        const here = new Map<string, number>();
        for (const charge of cardCharges(text)) {
            const key = `${charge.date}|${charge.name}|${charge.currency}|${charge.amountMinor}`;
            const nth = (here.get(key) ?? 0) + 1;
            here.set(key, nth);
            // Twice on one statement was bought twice. Twice on two statements is the same purchase.
            if (nth <= (counted.get(key) ?? 0)) continue;
            counted.set(key, nth);
            charges.push({ ...charge, asn });
        }
    }
    return charges;
}

const MAX_DAYS_TO_PAY = 60;

/** Finds the statement a payment to the card company was for: its amount is printed there and it came after the last charge. */
export function paidStatements(documents: readonly CardStatement[]): (payment: { date: string; amountMinor: bigint }) => boolean {
    const statements = documents.flatMap(({ text }) => {
        const last = cardCharges(text).reduce((latest, c) => (c.date > latest ? c.date : latest), '');
        if (!last) return [];
        const amounts = new Set(Array.from(text.matchAll(/(?<![\d.'’])(\d{1,3}(?:['’]\d{3})+|\d+)\.(\d{2})(?![\d.])/g), (m) => BigInt(m[1].replace(/\D/g, '') + m[2])));
        return [{ last, amounts }];
    });
    return ({ date, amountMinor }) =>
        statements.some(({ last, amounts }) => amounts.has(amountMinor) && date >= last && (Date.parse(date) - Date.parse(last)) / 86_400_000 <= MAX_DAYS_TO_PAY);
}
