import { createHash } from 'node:crypto';
import { parseDecimalToMinor } from '../domain/money.ts';
import type { BankId, CreditDebit, Currency, EmailAlertResult } from '../domain/types.ts';

interface ParsedEmailHeaders {
    messageId: string;
    from: string;
    subject: string;
    dateIso: string;
    body: string;
}

const BANK_DOMAIN_HINTS: ReadonlyArray<[RegExp, BankId]> = [
    [/zkb\.ch/i, 'zkb'],
    [/ubs\.com/i, 'ubs'],
    [/postfinance\.ch/i, 'postfinance'],
    [/raiffeisen\.ch/i, 'raiffeisen'],
    [/valiant\.ch/i, 'valiant'],
];

const STATEMENT_READY_PATTERNS: readonly RegExp[] = [
    /neuer\s+(kontoauszug|e-dokument|beleg)/i,
    /new\s+(account\s+statement|e-document)/i,
    /nouveau\s+relev[eé]/i,
    /statement\s+(available|ready)/i,
];

function parseRawEml(rawEmail: string): ParsedEmailHeaders {
    const splitIdx = rawEmail.search(/\r?\n\r?\n/);
    const headerBlock = splitIdx >= 0 ? rawEmail.slice(0, splitIdx) : rawEmail;
    const body = splitIdx >= 0 ? rawEmail.slice(splitIdx).trim() : '';

    // Unfold RFC 5322 folded header lines before reading fields.
    const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
    const headers: Record<string, string> = {};
    for (const line of unfolded.split(/\r?\n/)) {
        const colon = line.indexOf(':');
        if (colon > 0) {
            const key = line.slice(0, colon).trim().toLowerCase();
            headers[key] = line.slice(colon + 1).trim();
        }
    }

    const fallbackId = createHash('sha256').update(rawEmail).digest('hex').slice(0, 24);
    const messageId = (headers['message-id'] ?? `<${fallbackId}@local>`).trim();
    const parsedDate = headers.date ? new Date(headers.date) : null;
    const dateIso =
        parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.toISOString().slice(0, 10) : '';

    return {
        messageId,
        from: headers.from ?? '',
        subject: headers.subject ?? '',
        dateIso,
        body,
    };
}

function detectBank(from: string, subject: string, body: string): BankId | null {
    const combined = `${from}\n${subject}\n${body}`;
    for (const [pattern, bankId] of BANK_DOMAIN_HINTS) {
        if (pattern.test(combined)) {
            return bankId;
        }
    }
    return null;
}

function extractAmountAndCurrency(text: string): { currency: Currency; amountMinor: bigint } | null {
    const match = /\b(CHF|EUR|USD)\s+([0-9][0-9',]*\.[0-9]{2})\b/i.exec(text);
    if (!match) {
        return null;
    }
    const ccy = match[1].toUpperCase();
    if (ccy !== 'CHF' && ccy !== 'EUR' && ccy !== 'USD') {
        return null;
    }
    return {
        currency: ccy,
        amountMinor: parseDecimalToMinor(match[2]),
    };
}

function detectCreditDebit(text: string): CreditDebit {
    if (/\b(gutschrift|eingang|credited|credit)\b/i.test(text)) {
        return 'CRDT';
    }
    return 'DBIT';
}

function extractLineField(body: string, labelPattern: RegExp): string | null {
    for (const line of body.split(/\r?\n/)) {
        const match = labelPattern.exec(line);
        if (match && match[1]) {
            return match[1].trim();
        }
    }
    return null;
}

export function parseBankEmailAlert(rawEmail: string, sourceName: string): EmailAlertResult {
    const email = parseRawEml(rawEmail);
    const bankId = detectBank(email.from, email.subject, email.body);
    if (!bankId) {
        return {
            kind: 'ignored',
            messageId: email.messageId,
            reason: 'Sender/body does not match a configured Swiss bank',
        };
    }

    const fullText = `${email.subject}\n${email.body}`;
    const money = extractAmountAndCurrency(fullText);

    // Swiss banks frequently withhold amounts from notification emails for privacy;
    // treat those as a "statement ready to import" trigger instead of dropping them.
    if (!money) {
        if (STATEMENT_READY_PATTERNS.some((p) => p.test(fullText))) {
            return {
                kind: 'statement_ready',
                messageId: email.messageId,
                bankId,
                subject: email.subject,
                receivedDate: email.dateIso,
            };
        }
        return {
            kind: 'ignored',
            messageId: email.messageId,
            reason: 'No monetary amount or statement-ready marker found',
        };
    }

    const ibanMatch = /\b(CH\d{2}[A-Z0-9]{12,21})\b/i.exec(fullText);
    const accountIban = ibanMatch ? ibanMatch[1].toUpperCase() : `UNKNOWN-${bankId.toUpperCase()}`;
    const counterparty =
        extractLineField(email.body, /^(?:Begünstigter|Empfänger|Counterparty|Merchant)\s*:\s*(.+)$/i) ??
        email.subject;
    const explicitDate = extractLineField(email.body, /^(?:Datum|Valuta|Date)\s*:\s*(\d{4}-\d{2}-\d{2})$/i);
    const bookingDate = explicitDate ?? email.dateIso;

    return {
        kind: 'detailed_alert',
        messageId: email.messageId,
        bankId,
        transaction: {
            bankId,
            accountIban,
            bookingStatus: 'PENDING',
            creditDebit: detectCreditDebit(fullText),
            currency: money.currency,
            amountMinor: money.amountMinor,
            bookingDate,
            valueDate: null,
            acctSvcrRef: `IMAP-${createHash('sha256').update(email.messageId).digest('hex').slice(0, 16)}`,
            ntryRef: null,
            counterpartyName: counterparty,
            counterpartyIban: null,
            qrReference: null,
            qrReferenceType: null,
            qrReferenceValid: null,
            remittanceInfo: email.subject,
            sourceFile: sourceName,
        },
    };
}
