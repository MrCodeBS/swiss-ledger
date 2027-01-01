import { foldAscii } from '../dms/classification-rules.ts';
import { readDueDate } from '../dms/invoice-extractor.ts';
import type { BillStatus, DmsDocument } from '../dms/vault.ts';
import type { Currency, NormalizedTransaction } from '../domain/types.ts';
import { cardCharges, chargesOnce } from '../running-costs/card-statement.ts';

export type BillDocument = DmsDocument & { text: string };

export interface Bill {
    asn: number;
    correspondent: string;
    date: string;
    dueDate: string | null;
    currency: Currency;
    amountMinor: bigint;
    status: Exclude<BillStatus, 'NOT_A_BILL'>;
    /** False once someone has chosen the status. */
    automatic: boolean;
    paidOn: string | null;
    /** When it was last put into a payment file. */
    paymentFileOn: string | null;
    /** So long ago that a payment was most likely made before the app was used. */
    old: boolean;
}

interface BillInput {
    documents: readonly BillDocument[];
    transactions: readonly NormalizedTransaction[];
    links: ReadonlyArray<{ asn: number; txRef: string; strategy: string }>;
    today: string;
}

interface Payment {
    ref: string | null;
    date: string;
    name: string;
    currency: Currency;
    amountMinor: bigint;
}

const NEVER_BILLS = new Set<DmsDocument['docType']>(['RECEIPT', 'CONTRACT', 'CERTIFICATE', 'COMPANY', 'EMPLOYMENT']);
const ASKS_FOR_MONEY = /zahlbar\s+(?:bis|innert|innerhalb)|zu bezahlen bis|zahlungsfrist|zahlteil|einzahlungsschein|payable\s+(?:by|within)|payment part|payment due|due date|section paiement|payable (?:jusqu|dans)/i;
/** Words that many names share. */
const COMMON_WORDS = new Set(['gmbh', 'und', 'der', 'die', 'das', 'von', 'the', 'and', 'des', 'les', 'schweiz', 'switzerland', 'suisse', 'swiss', 'bank', 'stadt', 'zuerich', 'zurich', 'bern', 'basel', 'genf', 'luzern']);
const MAX_DAYS_LATE = 90;
const OLD_AFTER_DAYS = 180;

const daysBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;
const words = (name: string) => foldAscii(name).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !COMMON_WORDS.has(w));

function isBill(doc: BillDocument): boolean {
    if (doc.paymentStatus) return doc.paymentStatus !== 'NOT_A_BILL';
    if (doc.amountMinor <= 0n || NEVER_BILLS.has(doc.docType)) return false;
    // A bank statement asks for nothing, a credit card bill does.
    if (doc.docType === 'BANK_STMT') return cardCharges(doc.text).length > 0;
    return doc.docType === 'INVOICE' || doc.docType === 'UTILITIES' || doc.qrrReference !== null || ASKS_FOR_MONEY.test(doc.text);
}

function isPaymentFor(bill: BillDocument, dueDate: string | null, payment: Payment): boolean {
    if (payment.currency !== bill.currency || payment.amountMinor !== bill.amountMinor || payment.date < bill.date) return false;
    const last = dueDate !== null && dueDate > bill.date ? dueDate : bill.date;
    if (daysBetween(last, payment.date) > MAX_DAYS_LATE) return false;
    const paidTo = new Set(words(payment.name));
    return words(bill.correspondent).some((w) => paidTo.has(w));
}

/** Every bill in the archive: the open ones first, the most urgent on top. */
export function listBills({ documents, transactions, links, today }: BillInput): Bill[] {
    const payments: Payment[] = [
        ...transactions
            .filter((t) => t.creditDebit === 'DBIT' && t.bookingStatus === 'BOOKED')
            .map((t) => ({ ref: t.acctSvcrRef, date: t.bookingDate, name: `${t.counterpartyName ?? ''} ${t.remittanceInfo ?? ''}`, currency: t.currency, amountMinor: t.amountMinor })),
        ...chargesOnce(documents).map((c) => ({ ref: null, date: c.date, name: c.name, currency: c.currency, amountMinor: c.amountMinor })),
    ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    // Amount and date alone can fit by chance. The reference of a QR-bill cannot.
    const byReference = new Map(links.filter((l) => l.strategy === 'EXACT_QRR').map((l) => [l.asn, l.txRef]));

    const found = documents.filter(isBill).map((doc) => ({ doc, dueDate: readDueDate(doc.text, doc.date) }));
    const paidBy = new Map<number, Payment>();
    const used = new Set<Payment>();
    const settle = (asn: number, payment: Payment | undefined) => {
        if (!payment) return;
        paidBy.set(asn, payment);
        used.add(payment);
    };
    for (const { doc } of found) {
        const ref = byReference.get(doc.asn);
        if (ref) settle(doc.asn, payments.find((p) => p.ref === ref && !used.has(p)));
    }
    for (const { doc, dueDate } of found.toSorted((a, b) => (a.doc.date < b.doc.date ? -1 : a.doc.date > b.doc.date ? 1 : a.doc.asn - b.doc.asn))) {
        if (!paidBy.has(doc.asn)) settle(doc.asn, payments.find((p) => !used.has(p) && isPaymentFor(doc, dueDate, p)));
    }

    const bills = found.map(({ doc, dueDate }): Bill => {
        const chosen = doc.paymentStatus && doc.paymentStatus !== 'NOT_A_BILL' ? doc.paymentStatus : null;
        const payment = paidBy.get(doc.asn);
        const status = chosen ?? (payment ? 'PAID' : 'OPEN');
        return {
            asn: doc.asn,
            correspondent: doc.correspondent,
            date: doc.date,
            dueDate,
            currency: doc.currency,
            amountMinor: doc.amountMinor,
            status,
            automatic: chosen === null,
            paidOn: status !== 'PAID' ? null : chosen ? (doc.paidOn ?? null) : (payment?.date ?? null),
            paymentFileOn: doc.paymentFileOn ?? null,
            old: chosen === null && status === 'OPEN' && daysBetween(dueDate ?? doc.date, today) > OLD_AFTER_DAYS,
        };
    });
    const group = (b: Bill) => (b.old ? 2 : b.status === 'OPEN' ? 0 : 1);
    /** Open bills by due date, the others with the newest first. */
    const urgency = (b: Bill) => (b.dueDate === null ? `9999 ${b.date}` : b.dueDate);
    return bills.sort((a, b) => {
        if (group(a) !== group(b)) return group(a) - group(b);
        const [x, y] = group(a) === 0 ? [urgency(a), urgency(b)] : [b.date, a.date];
        return x < y ? -1 : x > y ? 1 : a.asn - b.asn;
    });
}
