import { localDate } from '../domain/local-date.ts';
import { formatMinor, sumMinor } from '../domain/money.ts';
import { bankNumberOf } from '../domain/swiss-validators.ts';
import type { Currency } from '../domain/types.ts';
import type { Payment } from './payment.ts';

export interface PlannedPayment extends Payment {
    /** Number of the bill in the archive. */
    no: number;
    currency: Currency;
    amountMinor: bigint;
    payOn: string;
}

export interface PaymentFile {
    /** Has to be new for every file, because banks use it to refuse a file sent twice. */
    id: string;
    createdAt: Date;
    payer: string;
    iban: string;
    /** Control totals, counted separately from the payments below. */
    count: number;
    sumMinor: bigint;
    payments: readonly PlannedPayment[];
}

type Node = [tag: string, content: string | Array<Node | null>, attributes?: string];

const NAMESPACE = 'urn:iso:std:iso:20022:tech:xsd:pain.001.001.09';
/** Edition 2.2 of the Swiss guidelines, in the form the banks ask for. */
const GUIDELINE = '0202';
/** What the Swiss Payment Standards allow in names and messages. */
const NOT_ALLOWED = /[^\u0020-\u007e\u00a1-\u017f\u0218-\u021b\u20ac]/g;

/** Text the banks accept, at most as long as they accept it. */
export function bankText(text: string, maxLength: number): string {
    return text
        .normalize('NFC')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201c\u201d\u201e]/g, '"')
        .replace(/[\u2010-\u2015]/g, '-')
        .replace(/\s/g, ' ')
        .replace(NOT_ALLOWED, '')
        .replace(/ +/g, ' ')
        .trim()
        .slice(0, maxLength)
        .trim();
}

const escapeXml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** Banks reject empty elements, so those are left out. */
function write(node: Node, indent = ''): string {
    const [tag, content, attributes = ''] = node;
    const start = `${indent}<${tag}${attributes}>`;
    if (typeof content === 'string') return content === '' ? '' : `${start}${escapeXml(content)}</${tag}>\n`;
    const inner = content.map((child) => (child ? write(child, `${indent}  `) : '')).join('');
    return inner === '' ? '' : `${start}\n${inner}${indent}</${tag}>\n`;
}

function addressNode({ address }: Payment): Node | null {
    const town = bankText(address?.town ?? '', 35);
    const country = address?.country ?? '';
    if (!address || !town || !/^[A-Z]{2}$/.test(country)) return null;
    return ['PstlAdr', [
        ['StrtNm', bankText(address.street, 70)],
        ['BldgNb', bankText(address.building, 16)],
        ['PstCd', bankText(address.postCode, 16)],
        ['TwnNm', town],
        ['Ctry', country],
    ]];
}

function remittanceNode({ referenceType, reference, message }: Payment): Node {
    const text = bankText(message ?? '', 140);
    if (referenceType === 'NON') return ['RmtInf', [['Ustrd', text]]];
    return ['RmtInf', [['Strd', [
        ['CdtrRefInf', [
            ['Tp', [['CdOrPrtry', [[referenceType === 'QRR' ? 'Prtry' : 'Cd', referenceType]]]]],
            ['Ref', reference ?? ''],
        ]],
        ['AddtlRmtInf', text],
    ]]]];
}

function paymentNode(p: PlannedPayment, fileId: string): Node {
    return ['CdtTrfTxInf', [
        ['PmtId', [['InstrId', `${fileId}-${p.no}`], ['EndToEndId', `ASN-${String(p.no).padStart(6, '0')}`]]],
        ['Amt', [['InstdAmt', formatMinor(p.amountMinor), ` Ccy="${p.currency}"`]]],
        ['Cdtr', [['Nm', bankText(p.name, 70)], addressNode(p)]],
        ['CdtrAcct', [['Id', [['IBAN', p.iban]]]]],
        remittanceNode(p),
    ]];
}

/** A payment file (ISO 20022 pain.001) after the Swiss Payment Standards, to upload in e-banking. */
export function buildPaymentFile(file: PaymentFile): string {
    const payer = bankText(file.payer, 70);
    const groups = Map.groupBy(file.payments, (p) => `${p.payOn} ${p.currency}`);
    const software = [['NAME', 'swiss-ledger'], ['SPSV', GUIDELINE]];

    const groupNodes = [...groups.values()].map((payments, i): Node => ['PmtInf', [
        ['PmtInfId', `${file.id}-${i + 1}`],
        ['PmtMtd', 'TRF'],
        // One line per payment on the statement, so each bill can be matched with its payment.
        ['BtchBookg', 'false'],
        ['NbOfTxs', String(payments.length)],
        ['CtrlSum', formatMinor(sumMinor(payments.map((p) => p.amountMinor)))],
        ['ReqdExctnDt', [['Dt', payments[0].payOn]]],
        ['Dbtr', [['Nm', payer]]],
        ['DbtrAcct', [['Id', [['IBAN', file.iban]]]]],
        ['DbtrAgt', [['FinInstnId', [['ClrSysMmbId', [['ClrSysId', [['Cd', 'CHBCC']]], ['MmbId', String(bankNumberOf(file.iban))]]]]]]],
        ...payments.map((p) => paymentNode(p, file.id)),
    ]]);

    return `<?xml version="1.0" encoding="UTF-8"?>\n${write(['Document', [['CstmrCdtTrfInitn', [
        ['GrpHdr', [
            ['MsgId', file.id],
            ['CreDtTm', `${localDate(file.createdAt)}T${file.createdAt.toTimeString().slice(0, 8)}`],
            ['NbOfTxs', String(file.count)],
            ['CtrlSum', formatMinor(file.sumMinor)],
            ['InitgPty', [['Nm', payer], ['CtctDtls', software.map(([type, value]): Node => ['Othr', [['ChanlTp', type], ['Id', value]]])]]],
        ]],
        ...groupNodes,
    ]]], ` xmlns="${NAMESPACE}"`])}`;
}
