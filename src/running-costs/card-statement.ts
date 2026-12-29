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

/** What was paid with the card. Payments to the card company and refunds are left out. */
export function cardCharges(text: string): CardCharge[] {
    if (!CARD_STATEMENT.test(text)) return [];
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
