import type { BillDocument } from '../bills/bills.ts';
import { invoiceIdFor, printedSwissIbans, readInvoice, readQr } from '../dms/invoice-extractor.ts';
import type { PostalAddress } from '../dms/qr-bill-parser.ts';
import { isQrIban, normalizeIban } from '../domain/swiss-validators.ts';
import type { ReferenceType } from './check.ts';

export interface Payment {
    iban: string;
    referenceType: ReferenceType;
    reference: string | null;
    name: string;
    address: PostalAddress | null;
    message: string | null;
}

/** Why the bill itself does not say clearly enough what to pay. */
export type ReadingProblem = 'NOT_FOR_PAYMENT' | 'AMOUNT_DIFFERS' | 'NO_ACCOUNT' | 'SEVERAL_ACCOUNTS';

export type PaymentReading = { payment: Payment; payer: string | null } | { problem: ReadingProblem };

/** Who to pay for a bill. The QR code decides; without one there must be exactly one account to pay to. */
export function readPayment(doc: BillDocument, ownIbans: readonly string[]): PaymentReading {
    const { payload: qr } = readQr(doc.text);
    const { invoiceNumber } = readInvoice(doc, doc.text).invoice;
    const numberOnBill = invoiceNumber === invoiceIdFor(doc.asn) ? null : invoiceNumber;

    if (qr) {
        if (ownIbans.includes(qr.iban)) return { problem: 'NO_ACCOUNT' };
        // An amount of zero marks a bill that is only for information.
        if (!qr.amountOpen && qr.amountMinor === 0n) return { problem: 'NOT_FOR_PAYMENT' };
        if (qr.currency !== doc.currency || (!qr.amountOpen && qr.amountMinor !== doc.amountMinor)) return { problem: 'AMOUNT_DIFFERS' };
        return {
            payment: {
                iban: qr.iban,
                referenceType: qr.referenceType,
                reference: qr.reference,
                name: qr.creditorName || doc.correspondent,
                address: qr.creditorAddress,
                message: qr.unstructuredMessage ?? (qr.referenceType === 'NON' ? numberOnBill : null),
            },
            payer: qr.debtorName,
        };
    }

    // Also those read wrongly, or the payment could go to the only other account on the page.
    const printed = printedSwissIbans(doc.text);
    const known = printed.length > 0 || !doc.iban ? printed : [normalizeIban(doc.iban)];
    const accounts = [...new Set(known)].filter((iban) => !ownIbans.includes(iban));
    if (accounts.length !== 1) return { problem: accounts.length === 0 ? 'NO_ACCOUNT' : 'SEVERAL_ACCOUNTS' };
    const [iban] = accounts;
    const withReference = isQrIban(iban) && doc.qrrReference !== null;
    return {
        payment: {
            iban,
            referenceType: withReference ? 'QRR' : 'NON',
            reference: withReference ? doc.qrrReference : null,
            name: doc.correspondent,
            address: null,
            message: withReference ? null : numberOnBill,
        },
        payer: null,
    };
}
