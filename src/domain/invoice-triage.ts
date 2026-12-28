import { validateQrrReference } from './qr-mod10.ts';
import { normalizeIban, normalizeSwissUid, validateIbanMod97, validateSwissUidMod11 } from './swiss-validators.ts';
import type { Currency } from './types.ts';

export interface ExtractedInvoice {
    id: string;
    invoiceNumber: string;
    vendorUid: string | null;
    iban: string;
    currency: Currency;
    subtotalMinor: bigint;
    vatMinor: bigint;
    totalMinor: bigint;
    issueDate: string;
    dueDate: string;
    hasQr: boolean;
    qrIban: string | null;
    qrTotalMinor: bigint | null;
    qrrReference: string | null;
}

export interface TriageBlacklist {
    ibans: readonly string[];
    uids: readonly string[];
}

export interface PaidInvoiceRecord {
    qrrReference?: string | null;
    vendorUid?: string | null;
    invoiceNumber: string;
}

export type TriageReason =
    | 'OK'
    | 'INVALID_IBAN'
    | 'INVALID_UID'
    | 'INVALID_QRR'
    | 'VAT_MATH_MISMATCH'
    | 'QR_TEXT_MISMATCH'
    | 'DUE_BEFORE_ISSUE'
    | 'BLACKLISTED'
    | 'DUPLICATE_INVOICE'
    | 'AMOUNT_OVER_LIMIT'
    | 'MISSING_DATA'
    | 'REGISTER_MISMATCH';

/** Checks that could not run because the document does not show the value. */
export type UncheckedField = 'UID' | 'INVOICE_NUMBER' | 'VAT' | 'DATES' | 'QR';

/** Result of looking up the vendor's UID in the commercial register. */
export type RegisterStatus = 'MATCH' | 'NAME_DIFFERS' | 'NOT_FOUND' | 'UNAVAILABLE';

export interface InvoiceDecision {
    invoiceId: string;
    decision: 'PAY' | 'NOT_PAY';
    reason: TriageReason;
    rereadRequired: boolean;
    unchecked?: readonly UncheckedField[];
    registerStatus?: RegisterStatus | null;
    registerName?: string | null;
}

export interface InvoiceTriageReport {
    decisions: InvoiceDecision[];
    totalInvoices: number;
    payCount: number;
    notPayCount: number;
    rereadCount: number;
    engine: 'gnucobol' | 'ts-fallback';
}

/** Larger invoices need approval by hand. Same value as WS-AMOUNT-LIMIT in COBOL. */
const AMOUNT_LIMIT_MINOR = 500_000n;

function compactDate(isoDate: string): string {
    return isoDate.replaceAll('-', '').slice(0, 8);
}

/**
 * Deterministic invoice triage matching services/cobol-ledger/src/invoice_triage.cbl.
 */
export function evaluateInvoiceTriage(
    invoices: readonly ExtractedInvoice[],
    blacklist: TriageBlacklist = { ibans: [], uids: [] },
    paidInvoices: readonly PaidInvoiceRecord[] = [],
): InvoiceTriageReport {
    const blockedIbans = new Set(blacklist.ibans.map(normalizeIban));
    const blockedUids = new Set(blacklist.uids.map(normalizeSwissUid));

    const paidQrrs = new Set<string>();
    const paidKeys = new Set<string>();
    for (const p of paidInvoices) {
        if (p.qrrReference) {
            paidQrrs.add(p.qrrReference.replace(/\s+/g, ''));
        }
        const uid = p.vendorUid ? normalizeSwissUid(p.vendorUid) : '';
        paidKeys.add(`${uid}|${p.invoiceNumber.trim().toUpperCase()}`);
    }

    const decisions: InvoiceDecision[] = [];
    let payCount = 0;
    let notPayCount = 0;
    let rereadCount = 0;

    for (const inv of invoices) {
        const iban = normalizeIban(inv.iban);
        const uid = inv.vendorUid ? normalizeSwissUid(inv.vendorUid) : '';
        const qrr = inv.qrrReference ? inv.qrrReference.replace(/\s+/g, '') : '';

        let reason: TriageReason = 'OK';
        let rereadRequired = false;

        if (!validateIbanMod97(iban)) {
            reason = 'INVALID_IBAN';
            rereadRequired = true;
        } else if (uid.length > 0 && !validateSwissUidMod11(uid)) {
            reason = 'INVALID_UID';
            rereadRequired = true;
        } else if (qrr.length > 0 && !validateQrrReference(qrr).valid) {
            reason = 'INVALID_QRR';
            rereadRequired = true;
        } else if (inv.subtotalMinor + inv.vatMinor !== inv.totalMinor) {
            reason = 'VAT_MATH_MISMATCH';
        } else if (
            inv.hasQr &&
            ((inv.qrTotalMinor !== null && inv.qrTotalMinor > 0n && inv.qrTotalMinor !== inv.totalMinor) ||
                (inv.qrIban !== null &&
                    inv.qrIban.trim().length > 0 &&
                    normalizeIban(inv.qrIban).slice(0, 21) !== iban.slice(0, 21)))
        ) {
            reason = 'QR_TEXT_MISMATCH';
        } else if (
            inv.issueDate.trim().length > 0 &&
            inv.dueDate.trim().length > 0 &&
            compactDate(inv.dueDate) < compactDate(inv.issueDate)
        ) {
            reason = 'DUE_BEFORE_ISSUE';
        } else if (blockedIbans.has(iban) || (uid.length > 0 && blockedUids.has(uid))) {
            reason = 'BLACKLISTED';
        } else {
            const invKey = `${uid}|${inv.invoiceNumber.trim().toUpperCase()}`;
            if ((qrr.length > 0 && paidQrrs.has(qrr)) || paidKeys.has(invKey)) {
                reason = 'DUPLICATE_INVOICE';
            } else if (inv.totalMinor > AMOUNT_LIMIT_MINOR) {
                reason = 'AMOUNT_OVER_LIMIT';
            }
        }

        const decision: 'PAY' | 'NOT_PAY' = reason === 'OK' ? 'PAY' : 'NOT_PAY';
        if (decision === 'PAY') {
            payCount += 1;
            if (qrr.length > 0) {
                paidQrrs.add(qrr);
            }
            paidKeys.add(`${uid}|${inv.invoiceNumber.trim().toUpperCase()}`);
        } else {
            notPayCount += 1;
            if (rereadRequired) {
                rereadCount += 1;
            }
        }

        decisions.push({
            invoiceId: inv.id,
            decision,
            reason,
            rereadRequired,
        });
    }

    return {
        decisions,
        totalInvoices: invoices.length,
        payCount,
        notPayCount,
        rereadCount,
        engine: 'ts-fallback',
    };
}
