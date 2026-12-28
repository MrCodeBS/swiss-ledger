import type { BankBalance, NormalizedTransaction, ParsedStatement } from '../domain/types.ts';

export const TXREC_RECORD_LENGTH = 100;

function padRight(value: string, width: number): string {
    return value.slice(0, width).padEnd(width, ' ');
}

function formatImplied15(minor: bigint): string {
    const abs = minor < 0n ? -minor : minor;
    return abs.toString().padStart(15, '0').slice(-15);
}

function compactDate(isoDate: string): string {
    return isoDate.replaceAll('-', '').slice(0, 8).padEnd(8, '0');
}

function formatBalanceRecord(type: 'O' | 'C', iban: string, balance: BankBalance): string {
    const sign = balance.signedMinor < 0n ? '-' : '+';
    const record =
        type +
        padRight(iban, 21) +
        padRight(balance.currency, 3) +
        sign +
        formatImplied15(balance.signedMinor) +
        compactDate(balance.date) +
        ' '.repeat(51);

    if (record.length !== TXREC_RECORD_LENGTH) {
        throw new Error(`Invalid balance record length ${record.length}`);
    }
    return record;
}

function formatTransactionRecord(tx: NormalizedTransaction): string {
    const status = tx.bookingStatus === 'BOOKED' ? 'B' : 'P';
    const qrr = tx.qrReferenceType === 'QRR' && tx.qrReference ? tx.qrReference : '';
    const record =
        'T' +
        padRight(tx.acctSvcrRef, 24) +
        padRight(tx.creditDebit, 4) +
        padRight(tx.currency, 3) +
        formatImplied15(tx.amountMinor) +
        compactDate(tx.bookingDate) +
        status +
        padRight(qrr, 27) +
        ' '.repeat(17);

    if (record.length !== TXREC_RECORD_LENGTH) {
        throw new Error(`Invalid transaction record length ${record.length}`);
    }
    return record;
}

/**
 * Formats a parsed statement into the fixed 100-byte layout defined in
 * services/cobol-ledger/copybooks/TXREC.cpy.
 */
export function formatStatementAsFixedWidthBatch(statement: ParsedStatement): string {
    const lines: string[] = [];
    if (statement.openingBalance) {
        lines.push(formatBalanceRecord('O', statement.accountIban, statement.openingBalance));
    }
    for (const tx of statement.transactions) {
        lines.push(formatTransactionRecord(tx));
    }
    if (statement.closingBalance) {
        lines.push(formatBalanceRecord('C', statement.accountIban, statement.closingBalance));
    }
    return `${lines.join('\n')}\n`;
}
