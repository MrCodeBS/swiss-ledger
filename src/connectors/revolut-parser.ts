import { createHash } from 'node:crypto';
import { checkRunningBalance } from '../cobol/balance.ts';
import { formatMinor, parseDecimalToMinor } from '../domain/money.ts';
import { runningBalance } from '../domain/running-balance.ts';
import type { BankBalance, Currency, NormalizedTransaction, ParsedStatement } from '../domain/types.ts';
import { readXlsxRows } from './xlsx-reader.ts';

/** Revolut files name no account number, so each currency gets a stand-in. */
const ACCOUNT_PREFIX = 'REVOLUT-';
/** Stands for the other side when money only moves between own accounts, cards and pockets. */
const OWN_MONEY = `${ACCOUNT_PREFIX}OWN`;
export const isRevolutAccount = (account: string) => account.startsWith(ACCOUNT_PREFIX);

const HEADINGS = {
    type: ['type', 'art', 'typ'],
    product: ['product', 'produkt'],
    started: ['started date', 'datum des beginns', 'startdatum', 'beginndatum'],
    completed: ['completed date', 'datum des abschlusses', 'abschlussdatum'],
    description: ['description', 'beschreibung'],
    amount: ['amount', 'betrag'],
    fee: ['fee', 'gebühr', 'gebühren'],
    currency: ['currency', 'währung'],
    state: ['state', 'status'],
    balance: ['balance', 'saldo', 'kontostand'],
} as const;
type Field = keyof typeof HEADINGS;
const FIELDS = Object.keys(HEADINGS) as Field[];

const NOT_DONE = /pending|revert|declin|fail|cancel|ausstehend|storn|rückgängig|abgelehnt|fehlgeschlagen/i;
const POCKET_ACCOUNT = /pocket|saving|vault|deposit|spar|tresor|einlage/i;
const TOP_UP = /top.?up|aufladung/i;
const EXCHANGE = /exchange|umtausch|wechsel/i;
const TRANSFER = /transfer|überweisung/i;
const CARD_TOP_UP = /top.?up by|^aufladung|apple pay|google pay/i;
const POCKET_MOVE = /\b(?:pocket|vault|tresor|sparkonto|savings)\b/i;
const NAME_PREFIX = /^(?:payment from|transfer (?:from|to)|from|to|zahlung (?:von|an)|überweisung (?:von|an)|von|an)\s+/i;

const NOT_REVOLUT = 'This is not a Revolut statement. In the Revolut app, choose Statement and then Excel or CSV.';

export interface RevolutFile {
    statement: ParsedStatement;
    /** Rows that are pending, reverted or belong to a pocket. */
    skipped: number;
    /** The day on which the balances stop adding up, or null. */
    brokenOn: string | null;
}

interface Row {
    type: string;
    description: string;
    currency: string;
    started: string;
    completed: string;
    feeMinor: bigint;
    amountMinor: bigint;
    balanceMinor: bigint;
}

function readCsvRows(text: string): string[][] {
    const heading = text.slice(0, text.search(/[\r\n]|$/));
    const separator = [',', ';', '\t'].reduce((best, s) => (heading.split(s).length > heading.split(best).length ? s : best));
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < text.length; i += 1) {
        const c = text[i];
        if (quoted) {
            if (c !== '"') cell += c;
            else if (text[i + 1] === '"') cell += text[(i += 1)];
            else quoted = false;
        } else if (c === '"' && cell === '') {
            quoted = true;
        } else if (c === separator || c === '\n') {
            row.push(cell);
            cell = '';
            if (c === '\n') rows.push(row.splice(0));
        } else if (c !== '\r') {
            cell += c;
        }
    }
    rows.push([...row, cell]);
    return rows;
}

function readRows(file: Buffer): string[][] {
    if (file.subarray(0, 2).toString('latin1') === 'PK') return readXlsxRows(file);
    if (file.length >= 4 && file.readUInt32BE(0) === 0xd0cf11e0) throw new Error('This is an old Excel format. Save it as .xlsx or CSV and try again.');
    return readCsvRows(file.toString('utf8').replace(/^\ufeff/, ''));
}

function findColumns(rows: string[][]): { headingRow: number; columns: Record<Field, number> } {
    for (const [headingRow, row] of rows.slice(0, 10).entries()) {
        const names = row.map((name) => name.normalize('NFC').trim().toLowerCase());
        const found = FIELDS.map((field) => [field, names.findIndex((name) => (HEADINGS[field] as readonly string[]).includes(name))] as const);
        if (found.every(([, column]) => column >= 0)) return { headingRow, columns: Object.fromEntries(found) as Record<Field, number> };
    }
    throw new Error(NOT_REVOLUT);
}

function parseAmount(raw: string): bigint {
    const text = raw.replace(/[\s'’]/g, '').replace('−', '-');
    // Excel stores 12.50 as 12.499999999999998.
    if (/^-?\d+(?:\.\d{4,})?(?:e[-+]?\d+)?$/i.test(text)) return parseDecimalToMinor(Number(text).toFixed(2));
    const decimal = /[.,](?=\d{1,2}$)/.exec(text);
    const whole = (decimal ? text.slice(0, decimal.index) : text).replace(/[.,]/g, '');
    const cents = decimal ? text.slice(decimal.index + 1) : '0';
    if (!/^-?\d+$/.test(whole) || !/^\d{1,2}$/.test(cents)) throw new Error(`"${raw}" is not an amount`);
    return parseDecimalToMinor(`${whole}.${cents}`);
}

/** Gives YYYY-MM-DDTHH:MM. Excel stores the days since 30 December 1899. */
function parseTime(raw: string): string {
    const text = raw.trim();
    if (/^\d{5}(?:\.\d+)?$/.test(text)) {
        return new Date(Date.UTC(1899, 11, 30) + Math.round(Number(text) * 86_400) * 1000).toISOString().slice(0, 16);
    }
    const iso = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d?):(\d\d)/.exec(text);
    const swiss = /^(\d\d?)\.(\d\d?)\.(\d{4})[ ,]+(\d\d?):(\d\d)/.exec(text);
    const [year, month, day, hour, minute] = iso ? iso.slice(1) : swiss ? [swiss[3], swiss[2], swiss[1], swiss[4], swiss[5]] : [];
    const time = `${year}-${month?.padStart(2, '0')}-${day?.padStart(2, '0')}T${hour?.padStart(2, '0')}:${minute}`;
    const date = new Date(`${time}Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 16) !== time) throw new Error(`"${raw}" is not a date`);
    return time;
}

/** Files are sorted by start, by completion or newest first. The right order is the one whose balances add up. */
function inOrder(rows: Row[]): Row[] {
    const reversed = rows.toReversed();
    const newestFirst = rows[0].completed > rows[rows.length - 1].completed;
    const byCompletion = (newestFirst ? reversed : rows).toSorted((a, b) => (a.completed < b.completed ? -1 : a.completed > b.completed ? 1 : 0));
    return [byCompletion, rows, reversed].find((order) => runningBalance(order).firstBreak === null) ?? byCompletion;
}

function isOwnMoney({ type, description }: Row): boolean {
    if (EXCHANGE.test(type)) return true;
    if (TOP_UP.test(type)) return CARD_TOP_UP.test(description);
    return (TRANSFER.test(type) || POCKET_MOVE.test(type)) && POCKET_MOVE.test(`${type} ${description}`);
}

/** The text is not part of it, because it depends on the language of the app. */
function referenceMaker(): (row: Row) => string {
    const seen = new Map<string, number>();
    return ({ started, currency, amountMinor, feeMinor, balanceMinor }) => {
        const key = [started, currency, amountMinor, feeMinor, balanceMinor].join('|');
        const count = (seen.get(key) ?? 0) + 1;
        seen.set(key, count);
        const hash = createHash('sha256').update(key).digest('hex').slice(0, 20).toUpperCase();
        return `RV-${hash}${count > 1 ? `-${count}` : ''}`;
    };
}

/** Reads the account statement that the Revolut app exports as Excel or CSV. */
export function parseRevolut(file: Buffer, sourceFile: string): RevolutFile {
    const all = readRows(file);
    const { headingRow, columns } = findColumns(all);
    const rows: Row[] = [];
    const currencies = new Set<string>();
    let skipped = 0;
    for (const [i, cells] of all.entries()) {
        if (i <= headingRow || cells.every((c) => !c.trim())) continue;
        const get = (field: Field) => (cells[columns[field]] ?? '').normalize('NFC').trim();
        if (NOT_DONE.test(get('state')) || !get('completed') || POCKET_ACCOUNT.test(get('product'))) {
            skipped += 1;
            continue;
        }
        try {
            const feeMinor = get('fee') ? parseAmount(get('fee')) : 0n;
            rows.push({
                type: get('type').replaceAll('_', ' '),
                description: get('description'),
                currency: get('currency').toUpperCase(),
                started: parseTime(get('started')),
                completed: parseTime(get('completed')),
                feeMinor,
                amountMinor: parseAmount(get('amount')) - feeMinor,
                balanceMinor: parseAmount(get('balance')),
            });
        } catch (err) {
            throw new Error(`Row ${i + 1} could not be read: ${err instanceof Error ? err.message : 'unknown value'}.`);
        }
        currencies.add(rows[rows.length - 1].currency);
    }

    if (rows.length === 0) throw new Error('This Revolut file has no completed payments.');
    if (currencies.size > 1) throw new Error('This file mixes several currencies. Export one account at a time.');
    const [name] = currencies;
    if (name !== 'CHF' && name !== 'EUR' && name !== 'USD') throw new Error(`This account is in ${name}. Only CHF, EUR and USD accounts can be imported.`);

    return { ...toStatement(inOrder(rows), name, file, sourceFile), skipped };
}

function toStatement(rows: Row[], currency: Currency, file: Buffer, sourceFile: string): Omit<RevolutFile, 'skipped'> {
    const accountIban = `${ACCOUNT_PREFIX}${currency}`;
    const reference = referenceMaker();
    const transactions: NormalizedTransaction[] = [];
    for (const row of rows) {
        const acctSvcrRef = reference(row);
        if (row.amountMinor === 0n) continue;
        const isTransfer = TRANSFER.test(row.type) || TOP_UP.test(row.type);
        const fee = row.feeMinor === 0n ? '' : ` (fee ${formatMinor(row.feeMinor)})`;
        transactions.push({
            bankId: 'revolut',
            accountIban,
            bookingStatus: 'BOOKED',
            creditDebit: row.amountMinor > 0n ? 'CRDT' : 'DBIT',
            currency,
            amountMinor: row.amountMinor > 0n ? row.amountMinor : -row.amountMinor,
            bookingDate: row.completed.slice(0, 10),
            valueDate: row.started.slice(0, 10),
            acctSvcrRef,
            ntryRef: null,
            counterpartyName: (isTransfer ? row.description.replace(NAME_PREFIX, '') : row.description) || null,
            counterpartyIban: isOwnMoney(row) ? OWN_MONEY : null,
            qrReference: null,
            qrReferenceType: null,
            qrReferenceValid: null,
            remittanceInfo: `${row.description}${fee}` || null,
            sourceFile,
        });
    }

    const { openingMinor, closingMinor, firstBreak } = checkRunningBalance(rows);
    const balance = (kind: BankBalance['kind'], signedMinor: bigint, date: string): BankBalance => ({
        kind, creditDebit: signedMinor < 0n ? 'DBIT' : 'CRDT', currency, signedMinor, date: date.slice(0, 10),
    });
    const fileSha256 = createHash('sha256').update(file).digest('hex');
    return {
        statement: {
            bankId: 'revolut',
            statementId: `REVOLUT-${fileSha256.slice(0, 12)}`,
            accountIban,
            currency,
            openingBalance: balance('OPBD', openingMinor, rows[0].completed),
            closingBalance: balance('CLBD', closingMinor, rows[rows.length - 1].completed),
            transactions,
            sourceFile,
            fileSha256,
            sourceType: 'bank_csv',
        },
        brokenOn: firstBreak === null ? null : rows[firstBreak - 1].completed.slice(0, 10),
    };
}
