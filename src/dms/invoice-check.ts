import { triageInvoicesWithCobol } from '../cobol/invoice-format.ts';
import { type CompanyRegister, mentionsCompany } from '../connectors/zefix.ts';
import type { StoredInvoiceCheck, VaultRepository } from '../db/repository.ts';
import {
    evaluateInvoiceTriage,
    type ExtractedInvoice,
    type InvoiceDecision,
    type PaidInvoiceRecord,
    type RegisterStatus,
} from '../domain/invoice-triage.ts';
import { validateSwissUidMod11 } from '../domain/swiss-validators.ts';
import { invoiceIdFor, type InvoiceOverrides, readInvoice } from './invoice-extractor.ts';
import type { DmsDocument } from './vault.ts';

const NEVER_AN_INVOICE = new Set(['RECEIPT', 'BANK_STMT', 'EMPLOYMENT', 'CONTRACT', 'CERTIFICATE', 'COMPANY']);

/** Utility, health and insurance bills get their own category but still need checking. */
export function needsInvoiceCheck(doc: DmsDocument, invoiceNumberFound: boolean): boolean {
    if (doc.docType === 'INVOICE') return true;
    if (NEVER_AN_INVOICE.has(doc.docType)) return false;
    return Boolean(doc.qrrReference) || (invoiceNumberFound && Boolean(doc.iban));
}

/** The checks to show. The category may have been corrected later, or the document thrown away. */
export function currentInvoiceChecks(checks: readonly StoredInvoiceCheck[], documents: readonly DmsDocument[]): Array<StoredInvoiceCheck & { sender: string | null }> {
    const byId = new Map(documents.map((d) => [invoiceIdFor(d.asn), d]));
    return checks.flatMap((check) => {
        const doc = byId.get(check.invoiceId);
        if (!doc && /^ASN-\d+$/.test(check.invoiceId)) return [];
        return doc && NEVER_AN_INVOICE.has(doc.docType) ? [] : [{ ...check, sender: doc?.correspondent ?? null }];
    });
}

/** Most bills have no QR code that could be read, and the printed text is checked anyway. */
export function isFullyChecked(check: StoredInvoiceCheck): boolean {
    return check.unchecked.every((field) => field === 'QR') && check.registerStatus !== 'NOT_FOUND' && check.registerStatus !== 'UNAVAILABLE';
}

/** Approved invoices that share a reference, or a number from the same sender. */
async function findApprovedTwins(
    repo: VaultRepository,
    doc: DmsDocument,
    invoice: ExtractedInvoice,
): Promise<PaidInvoiceRecord[]> {
    const twins: PaidInvoiceRecord[] = [];
    for (const check of await repo.listInvoiceDecisions()) {
        if (check.decision !== 'PAY' || check.invoiceId === invoice.id) continue;
        const asn = /^ASN-(\d+)$/.exec(check.invoiceId);
        const other = asn ? await repo.getDocumentByAsn(Number(asn[1])) : null;
        const sameReference = Boolean(invoice.qrrReference) && other?.qrrReference === invoice.qrrReference;
        const sameVendor =
            check.vendorUid && invoice.vendorUid
                ? check.vendorUid === invoice.vendorUid
                : other?.correspondent === doc.correspondent;
        if (sameReference || (sameVendor && check.invoiceNumber === invoice.invoiceNumber)) {
            twins.push({
                qrrReference: other?.qrrReference,
                vendorUid: invoice.vendorUid,
                invoiceNumber: check.invoiceNumber,
            });
        }
    }
    return twins;
}

async function checkRegister(
    register: CompanyRegister | null,
    uid: string | null,
    text: string,
): Promise<{ status: RegisterStatus; name: string | null } | null> {
    if (!register || !uid || !validateSwissUidMod11(uid)) return null;
    try {
        const names = await register.findNames(uid);
        if (!names) return { status: 'NOT_FOUND', name: null };
        return { status: mentionsCompany(text, names) ? 'MATCH' : 'NAME_DIFFERS', name: names[0] };
    } catch {
        return { status: 'UNAVAILABLE', name: null };
    }
}

/** Checks one stored document and saves the result. Returns null when it is not an invoice. */
export async function checkInvoiceDocument(
    repo: VaultRepository,
    doc: DmsDocument,
    text: string,
    register: CompanyRegister | null,
    overrides: InvoiceOverrides = {},
): Promise<StoredInvoiceCheck | null> {
    const { invoice, unchecked } = readInvoice(doc, text, overrides);
    if (!needsInvoiceCheck(doc, !unchecked.includes('INVOICE_NUMBER'))) return null;

    let decision: InvoiceDecision;
    if (!invoice.iban || invoice.totalMinor <= 0n) {
        decision = { invoiceId: invoice.id, decision: 'NOT_PAY', reason: 'MISSING_DATA', rereadRequired: true };
    } else {
        const twins = await findApprovedTwins(repo, doc, invoice);
        const none = { ibans: [], uids: [] };
        decision =
            triageInvoicesWithCobol([invoice], none, twins).decisions[0] ??
            evaluateInvoiceTriage([invoice], none, twins).decisions[0];
    }

    const company = await checkRegister(register, invoice.vendorUid, text);
    if (decision.decision === 'PAY' && company?.status === 'NAME_DIFFERS') {
        decision = { ...decision, decision: 'NOT_PAY', reason: 'REGISTER_MISMATCH' };
    }

    await repo.upsertInvoiceDecisions(
        [invoice],
        [{ ...decision, unchecked, registerStatus: company?.status ?? null, registerName: company?.name ?? null }],
    );
    const id = invoiceIdFor(doc.asn);
    return (await repo.listInvoiceDecisions()).find((c) => c.invoiceId === id) ?? null;
}
