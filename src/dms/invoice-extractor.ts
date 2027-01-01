import type { ExtractedInvoice, UncheckedField } from '../domain/invoice-triage.ts';
import { normalizeIban, normalizeSwissUid, validateIbanMod97 } from '../domain/swiss-validators.ts';
import { amountOnLine, detectAmount, detectIban, detectTotal, findDate } from './classifier.ts';
import { findEmbeddedQrBillPayload } from './extractor.ts';
import { parseSwissQrBillPayload, type SwissQrBillPayload } from './qr-bill-parser.ts';
import type { DmsDocument } from './vault.ts';

export interface InvoiceReading {
    invoice: ExtractedInvoice;
    /** Fields the document did not show, so the matching check proves nothing. */
    unchecked: UncheckedField[];
}

/** Values the user typed in, which win over anything read from the file. */
export interface InvoiceOverrides {
    totalMinor?: bigint;
    iban?: string;
}

const MAX_NUMBER_LENGTH = 20;
/** Swiss totals are rounded to 5 Rappen, so subtotal plus VAT may be off by 2. */
const ROUNDING_MINOR = 2n;

const UID = /\bCHE[-\s]?\d{3}[.\s]?\d{3}[.\s]?\d{3}(?!\d)/i;
const SWISS_IBAN = /\b(?:CH|LI)\d{2}(?:\s?[0-9A-Z]{4}){4}\s?[0-9A-Z]\b/g;
const INVOICE_NUMBER =
    /(?:rechnungs?[-\s]?(?:nummer|nr\b\.?|no\b\.?)|invoice\s?(?:number|no\b\.?|#)|(?:num[ée]ro de facture|facture\s?(?:n[°o]\.?|num[ée]ro))|(?:numero fattura|fattura\s?(?:n\.|nr\.?)))\s{0,3}[:#]?\s{0,20}([A-Z0-9][A-Z0-9./-]{0,40})/gi;

const DUE_LABEL = /zahlbar|fällig|zahlungsfrist|payable|\bdue\b|échéance|scadenza/i;
const ISSUE_LABEL = /rechnungsdatum|ausstellungsdatum|invoice date|date de (?:la )?facture|data fattura|\bdatum\b|\bdate\b/i;
const PAYMENT_TERM = /(?:innert|innerhalb(?: von)?|within|dans les|entro)\s+(\d{1,3})\s+(?:tage|days|jours|giorni)/i;

const VAT_LINE = /\b(?:mwst|mehrwertsteuer|vat|tva|iva)\b/i;
const NOT_VAT_AMOUNT = /inkl|incl|exkl|excl|ohne|\btotal\b|CHE[-\s]?\d/i;
const SUBTOTAL_LINE = /zwischen(?:summe|total)|sub-?total|\bnetto(?:betrag)?\b|(?:exkl|excl|ohne|hors)\.?\s?(?:mwst|vat|tva|iva)/i;

function findInvoiceNumber(text: string): string | null {
    for (const m of text.matchAll(INVOICE_NUMBER)) {
        const value = m[1].replace(/[./-]+$/, '').toUpperCase();
        // The COBOL record holds 20 characters; the end is the part that varies.
        if (/\d/.test(value) && !findDate(value)) return value.slice(-MAX_NUMBER_LENGTH);
    }
    return null;
}

function findLabelledDate(lines: readonly string[], label: RegExp, not?: RegExp): string | null {
    for (let i = 0; i < lines.length; i += 1) {
        const at = lines[i].search(label);
        if (at < 0 || not?.test(lines[i])) continue;
        const next = /^\d/.test(lines[i + 1] ?? '') ? lines[i + 1] : '';
        const date = findDate(lines[i].slice(at)) ?? findDate(next);
        if (date) return date;
    }
    return null;
}

function addDays(isoDate: string, days: number): string {
    const date = new Date(`${isoDate}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

/** The last day to pay. A term such as "30 days" counts from the date of the bill. */
export function readDueDate(text: string, documentDate: string): string | null {
    const { printed } = readQr(text);
    const lines = printed.split('\n').map((l) => l.trim()).filter(Boolean);
    const term = PAYMENT_TERM.exec(printed);
    return (
        findLabelledDate(lines, DUE_LABEL) ??
        (term && addDays(findLabelledDate(lines, ISSUE_LABEL, DUE_LABEL) ?? documentDate, Number(term[1])))
    );
}

function absDiff(a: bigint, b: bigint): bigint {
    return a > b ? a - b : b - a;
}

function readVat(lines: readonly string[], totalMinor: bigint): { subtotalMinor: bigint; vatMinor: bigint } | null {
    const vats: bigint[] = [];
    const subtotals: bigint[] = [];
    for (const line of lines) {
        const amount = amountOnLine(line, 'CHF')?.amountMinor;
        if (amount === undefined) continue;
        if (SUBTOTAL_LINE.test(line)) subtotals.push(amount);
        else if (VAT_LINE.test(line) && !NOT_VAT_AMOUNT.test(line)) vats.push(amount);
    }
    if (vats.length === 0 || subtotals.length === 0) return null;

    // Several VAT lines are either different rates (add them) or a repeated summary.
    const vatSum = vats.reduce((a, b) => a + b, 0n);
    for (const vat of [vatSum, ...vats]) {
        for (const subtotal of subtotals) {
            if (absDiff(subtotal + vat, totalMinor) <= ROUNDING_MINOR) {
                return { subtotalMinor: totalMinor - vat, vatMinor: vat };
            }
        }
    }
    return { subtotalMinor: subtotals[subtotals.length - 1], vatMinor: vatSum };
}

/** The data of the QR code, and the text without it. */
export function readQr(text: string): { payload: SwissQrBillPayload | null; printed: string } {
    const normalized = text.replaceAll('\r\n', '\n');
    const raw = findEmbeddedQrBillPayload(normalized);
    if (!raw) return { payload: null, printed: normalized };
    try {
        return { payload: parseSwissQrBillPayload(raw), printed: normalized.replace(raw, '\n') };
    } catch {
        return { payload: null, printed: normalized };
    }
}

/** Swiss account numbers printed on the document, right or wrong, without those in the QR code. */
export function printedSwissIbans(text: string): string[] {
    return Array.from(readQr(text).printed.matchAll(SWISS_IBAN), (m) => normalizeIban(m[0]));
}

export function invoiceIdFor(asn: number): string {
    return `ASN-${String(asn).padStart(6, '0')}`;
}

/** Reads the fields the invoice checks need from the text of a stored document. */
export function readInvoice(doc: DmsDocument, text: string, overrides: InvoiceOverrides = {}): InvoiceReading {
    const { payload: qr, printed } = readQr(text);
    const lines = printed
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
    const unchecked: UncheckedField[] = [];

    // The QR code and the printed text are read separately, so the engine can compare them.
    let printedTotal = detectTotal(printed);
    if (!printedTotal) {
        // Without a "total" line, the QR amount beats the largest number if it is printed too.
        const qrAmountPrinted = qr !== null && lines.some((l) => amountOnLine(l, 'CHF')?.amountMinor === qr.amountMinor);
        printedTotal = qrAmountPrinted ? qr : detectAmount(printed);
    }
    const totalMinor =
        overrides.totalMinor ??
        (printedTotal.amountMinor > 0n ? printedTotal.amountMinor : (qr?.amountMinor ?? doc.amountMinor));

    const printedIbans = Array.from(printed.matchAll(SWISS_IBAN), (m) => normalizeIban(m[0]));
    const validIban = printedIbans.find(validateIbanMod97) ?? detectIban(printed);
    // Invoices often print a normal IBAN next to the QR-IBAN; both are legitimate.
    const qrIbanPrinted = qr !== null && printedIbans.includes(qr.iban);
    const iban = overrides.iban ?? (qrIbanPrinted ? qr.iban : (validIban ?? printedIbans[0] ?? qr?.iban ?? doc.iban ?? ''));

    const uidMatch = UID.exec(printed);
    const vendorUid = uidMatch ? normalizeSwissUid(uidMatch[0]) : null;
    if (!vendorUid) unchecked.push('UID');

    const invoiceNumber = findInvoiceNumber(printed);
    if (!invoiceNumber) unchecked.push('INVOICE_NUMBER');

    const vat = readVat(lines, totalMinor);
    if (!vat) unchecked.push('VAT');

    const issueDate = findLabelledDate(lines, ISSUE_LABEL, DUE_LABEL);
    let dueDate = findLabelledDate(lines, DUE_LABEL);
    const term = PAYMENT_TERM.exec(printed);
    if (!dueDate && issueDate && term) dueDate = addDays(issueDate, Number(term[1]));
    if (!issueDate || !dueDate) unchecked.push('DATES');

    if (!qr) unchecked.push('QR');

    return {
        invoice: {
            id: invoiceIdFor(doc.asn),
            // Unique, so two invoices without a number never look like duplicates.
            invoiceNumber: invoiceNumber ?? invoiceIdFor(doc.asn),
            vendorUid,
            iban,
            currency: doc.currency,
            subtotalMinor: vat?.subtotalMinor ?? totalMinor,
            vatMinor: vat?.vatMinor ?? 0n,
            totalMinor,
            issueDate: issueDate ?? '',
            dueDate: dueDate ?? '',
            hasQr: qr !== null,
            qrIban: qr?.iban ?? null,
            qrTotalMinor: qr?.amountMinor ?? null,
            qrrReference: qr?.referenceType === 'QRR' ? qr.reference : doc.qrrReference,
        },
        unchecked,
    };
}
