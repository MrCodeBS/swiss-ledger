import type { Bill, BillDocument } from '../bills/bills.ts';
import { checkPaymentsWithCobol } from '../cobol/payments.ts';
import type { CheckProblem, PaymentCheck } from './check.ts';
import type { PlannedPayment } from './pain001.ts';
import { type Payment, readPayment, type ReadingProblem } from './payment.ts';

export type PaymentProblem = ReadingProblem | CheckProblem | 'ON_HOLD';

interface PlanInput {
    bills: readonly Bill[];
    documents: readonly BillDocument[];
    ownIbans: readonly string[];
    /** Numbers of the bills the invoice check has put on hold. */
    onHold: ReadonlySet<number>;
    today: string;
    /** Pay everything today instead of on the due dates. */
    payNow?: boolean;
}

export interface PaymentPlan {
    payments: PlannedPayment[];
    problems: Map<number, PaymentProblem>;
    check: PaymentCheck;
    /** Your name, as the companies write it on their bills. */
    payer: string | null;
}

/** Works out how to pay each bill, or why the app cannot. */
export function planPayments({ bills, documents, ownIbans, onHold, today, payNow = false }: PlanInput): PaymentPlan {
    const documentOf = new Map(documents.map((d) => [d.asn, d]));
    const problems = new Map<number, PaymentProblem>();
    const readings: Array<{ bill: Bill; payment: Payment }> = [];
    let payer: string | null = null;
    for (const bill of bills) {
        const doc = documentOf.get(bill.asn);
        const reading: ReturnType<typeof readPayment> = doc ? readPayment(doc, ownIbans) : { problem: 'NO_ACCOUNT' };
        if ('payer' in reading) payer ??= reading.payer;
        if ('problem' in reading) problems.set(bill.asn, reading.problem);
        else if (onHold.has(bill.asn)) problems.set(bill.asn, 'ON_HOLD');
        else readings.push({ bill, payment: reading.payment });
    }

    const check = checkPaymentsWithCobol(
        readings.map(({ bill, payment }) => ({
            no: bill.asn,
            currency: bill.currency,
            amountMinor: bill.amountMinor,
            iban: payment.iban,
            referenceType: payment.referenceType,
            reference: payment.reference,
            dueDate: payNow ? null : bill.dueDate,
        })),
        today,
    );
    for (const [no, problem] of check.problems) problems.set(no, problem);
    const payments = readings.flatMap(({ bill, payment }) => {
        const payOn = check.payOn.get(bill.asn);
        return payOn ? [{ ...payment, no: bill.asn, currency: bill.currency, amountMinor: bill.amountMinor, payOn }] : [];
    });
    return { payments, problems, check, payer };
}
