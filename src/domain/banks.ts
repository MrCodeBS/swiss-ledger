import type { BankId } from './types.ts';

const KNOWN_BANKS: Array<[string, RegExp]> = [
    ['Zürcher Kantonalbank', /\bZKB\b|zürcher kantonalbank|zuercher kantonalbank/i],
    ['UBS', /\bUBS\b/],
    ['Credit Suisse', /credit suisse/i],
    ['PostFinance', /postfinance/i],
    ['Raiffeisen', /raiffeisen/i],
    ['Valiant', /\bvaliant\b/i],
    ['Migros Bank', /migros bank/i],
    ['Bank Cler', /bank cler/i],
    ['Berner Kantonalbank', /\bBEKB\b|berner kantonalbank/i],
    ['Luzerner Kantonalbank', /\bLUKB\b|luzerner kantonalbank/i],
    ['Basler Kantonalbank', /\bBKB\b|basler kantonalbank/i],
    ['Banque Cantonale Vaudoise', /\bBCV\b|banque cantonale vaudoise/i],
    ['Swissquote', /swissquote/i],
    ['Neon', /\bneon (?:switzerland|bank)|\bneon-free\b/i],
    ['Yuh', /\byuh\b/i],
    ['Revolut', /\brevolut\b/i],
    ['Wise', /\bwise (?:payments|europe)/i],
    ['N26', /\bN26\b/],
    ['Cembra', /\bcembra\b/i],
];

/** Banks the list does not know, such as "Musterische Kantonalbank" or "Sparkasse Muster". */
const OTHER_BANK = /kantonalbank|banque cantonale|\bsparkasse\b|\b(?:privat|regional)?bank (?:AG|SA)\b/i;

export const BANK_NAMES: Record<BankId, string> = {
    zkb: 'Zürcher Kantonalbank',
    ubs: 'UBS',
    postfinance: 'PostFinance',
    raiffeisen: 'Raiffeisen',
    valiant: 'Valiant',
    revolut: 'Revolut',
};

/** Letters a bank also sends to people who have no account there. */
const NOT_AS_CUSTOMER = new Set(['EMPLOYMENT', 'CERTIFICATE', 'COMPANY']);

export interface BankDocument {
    asn: number;
    docType: string;
    correspondent: string;
    /** Only needed for statements whose sender is not a bank. */
    text: string;
}

export interface BankEntry {
    name: string;
    /** Accounts with an uploaded statement. Zero if the bank only appears in documents. */
    accounts: number;
    documents: number[];
}

export function bankIn(sender: string): string | null {
    const name = sender.normalize('NFC').trim();
    return KNOWN_BANKS.find(([, words]) => words.test(name))?.[0] ?? (OTHER_BANK.test(name) ? name : null);
}

function bankOf(doc: BankDocument): string | null {
    if (NOT_AS_CUSTOMER.has(doc.docType)) return null;
    const sender = bankIn(doc.correspondent);
    if (sender || doc.docType !== 'BANK_STMT') return sender;
    // A statement also names the banks of other people, so only the heading counts.
    const heading = doc.text.normalize('NFC').split(/\r?\n/).filter((l) => l.trim()).slice(0, 5);
    const named = new Set(KNOWN_BANKS.filter(([, words]) => heading.some((l) => words.test(l))).map(([name]) => name));
    return named.size === 1 ? Array.from(named)[0] : null;
}

/** Every bank with an uploaded statement, then those that only appear in documents. */
export function listBanks(accounts: ReadonlyArray<{ bankId: BankId }>, documents: readonly BankDocument[]): BankEntry[] {
    const banks = new Map<string, BankEntry>();
    const entry = (name: string) => {
        const known = banks.get(name) ?? { name, accounts: 0, documents: [] };
        banks.set(name, known);
        return known;
    };
    for (const { bankId } of accounts) entry(BANK_NAMES[bankId]).accounts += 1;
    for (const doc of documents) {
        const name = bankOf(doc);
        if (name) entry(name).documents.push(doc.asn);
    }
    return Array.from(banks.values()).sort((a, b) => Number(b.accounts > 0) - Number(a.accounts > 0) || a.name.localeCompare(b.name, 'de'));
}
