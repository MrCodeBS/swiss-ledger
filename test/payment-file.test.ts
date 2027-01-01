import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { BillDocument } from '../src/bills/bills.ts';
import { resolveBinary } from '../src/cobol/client.ts';
import { checkPaymentsWithCobol } from '../src/cobol/payments.ts';
import { localDate } from '../src/domain/local-date.ts';
import { checkPayments, type PaymentToCheck } from '../src/payments/check.ts';
import { buildPaymentFile } from '../src/payments/pain001.ts';
import { readPayment } from '../src/payments/payment.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

// Tuesday
const TODAY = '2026-12-29';
const OWN = 'CH9300762011623852957';
const IBAN = 'CH7600230230123456789';
const QR_IBAN = 'CH4431999123000889012';
const QRR = '210000000003139471430009017';
const SCOR = 'RF18539007547034';
/** Not in the sample statements, so this bill is still open. */
const UNPAID_QRR = '000000000000000000123456786';

const pay = (no: number, extra: Partial<PaymentToCheck> = {}): PaymentToCheck => ({
    no, currency: 'CHF', amountMinor: 5900n, iban: IBAN, referenceType: 'NON', reference: null, dueDate: null, ...extra,
});
const problemOf = (extra: Partial<PaymentToCheck>) => checkPayments([pay(1, extra)], TODAY).problems.get(1) ?? null;

test('checks accounts, references and amounts', () => {
    assert.equal(problemOf({}), null);
    assert.equal(problemOf({ iban: 'LI21088100002324013AA' }), null);
    assert.equal(problemOf({ iban: `${IBAN.slice(0, 20)}8` }), 'IBAN');
    assert.equal(problemOf({ iban: 'DE89370400440532013000' }), 'IBAN', 'only Swiss and Liechtenstein accounts');
    assert.equal(problemOf({ iban: '' }), 'IBAN');

    assert.equal(problemOf({ iban: QR_IBAN, referenceType: 'QRR', reference: QRR }), null);
    assert.equal(problemOf({ iban: QR_IBAN }), 'NEEDS_QRR');
    assert.equal(problemOf({ iban: QR_IBAN, referenceType: 'SCOR', reference: SCOR }), 'NEEDS_QRR');
    assert.equal(problemOf({ referenceType: 'QRR', reference: QRR }), 'NEEDS_QR_IBAN');
    assert.equal(problemOf({ iban: QR_IBAN, referenceType: 'QRR', reference: `${QRR.slice(0, 26)}8` }), 'REFERENCE');
    assert.equal(problemOf({ iban: QR_IBAN, referenceType: 'QRR', reference: null }), 'REFERENCE');
    assert.equal(problemOf({ referenceType: 'SCOR', reference: SCOR }), null);
    assert.equal(problemOf({ referenceType: 'SCOR', reference: 'RF19539007547034' }), 'REFERENCE');

    assert.equal(problemOf({ currency: 'EUR' }), null);
    assert.equal(problemOf({ currency: 'USD' }), 'CURRENCY');
    assert.equal(problemOf({ amountMinor: 0n }), 'AMOUNT');
    assert.equal(problemOf({ amountMinor: 999_999_999_999n }), null);
    assert.equal(problemOf({ amountMinor: 1_000_000_000_000n }), 'AMOUNT');
});

test('pays on the due date, but not late because of a weekend', () => {
    const dayFor = (dueDate: string | null, today = TODAY) => checkPayments([pay(1, { dueDate })], today).payOn.get(1);
    assert.equal(dayFor(null), TODAY);
    assert.equal(dayFor('2026-12-01'), TODAY, 'overdue bills are paid at once');
    assert.equal(dayFor('2027-01-07'), '2027-01-07');
    assert.equal(dayFor('2027-01-09'), '2027-01-08', 'Saturday');
    assert.equal(dayFor('2027-01-10'), '2027-01-08', 'Sunday');
    assert.equal(dayFor('2027-01-10', '2027-01-09'), '2027-01-09', 'never in the past');
    assert.throws(() => checkPayments([pay(1, { dueDate: '2026-02-29' })], TODAY), /date/);
});

test('leaves out wrong and repeated payments and adds up the rest', () => {
    const qr = { iban: QR_IBAN, referenceType: 'QRR', reference: QRR } as const;
    const result = checkPayments([
        pay(1, qr), pay(2, qr), pay(3), pay(4), pay(5, { iban: 'CH00' }), pay(6, { currency: 'EUR', amountMinor: 101n }), pay(7, { ...qr, amountMinor: 5901n }),
    ], TODAY);
    // Two equal payments without a reference can be right, such as two months of rent.
    assert.deepEqual([...result.problems], [[2, 'DUPLICATE'], [5, 'IBAN']]);
    assert.deepEqual([...result.payOn.keys()], [1, 3, 4, 6, 7]);
    assert.deepEqual(result.totals, [{ currency: 'CHF', payments: 4, amountMinor: 23601n }, { currency: 'EUR', payments: 1, amountMinor: 101n }]);
    assert.deepEqual([result.count, result.sumMinor], [5, 23702n]);
});

test('COBOL and TypeScript agree on payments', { skip: !resolveBinary('payment_check') && 'needs GnuCOBOL' }, () => {
    const ibans = [IBAN, QR_IBAN, OWN, 'LI21088100002324013AA', `${IBAN.slice(0, 20)}8`, 'DE89370400440532013000', '', 'CH93|0762011623852957', 'CH930076201162385295Z', `${IBAN}0`];
    const references = [null, QRR, SCOR, `${QRR.slice(0, 26)}8`, 'RF19539007547034', 'RF', 'ü', `${QRR}0`, 'X'.repeat(60)];
    const many: PaymentToCheck[] = [];
    for (const iban of ibans) {
        for (const reference of references) {
            for (const referenceType of ['NON', 'QRR', 'SCOR'] as const) {
                const i = many.length;
                many.push(pay(i + 1, {
                    iban, reference, referenceType, currency: (['CHF', 'EUR', 'CHF', 'USD'] as const)[i % 4], amountMinor: i % 11 === 0 ? 0n : BigInt((i % 3) + 1) * 12345n,
                    dueDate: i % 5 === 0 ? null : `2027-01-${String((i % 28) + 1).padStart(2, '0')}`,
                }));
            }
        }
    }
    many.push(pay(900, { amountMinor: 999_999_999_999n }), pay(901, { amountMinor: 1_000_000_000_000n }));
    for (const today of [TODAY, '2027-01-09', '2027-01-10']) {
        const { engine, ...result } = checkPaymentsWithCobol(many, today);
        assert.equal(engine, 'gnucobol');
        assert.deepEqual(result, checkPayments(many, today));
    }
});

const qrCode = (extra: { iban?: string; type?: string; street?: string; building?: string; amount?: string; ref?: [string, string]; message?: string; name?: string } = {}) => [
    'SPC', '0200', '1', extra.iban ?? QR_IBAN, extra.type ?? 'S', extra.name ?? 'Muster & Söhne AG', extra.street ?? 'Bahnhofstrasse', extra.building ?? '1a', ...(extra.type === 'K' ? ['', ''] : ['8001', 'Zürich']), 'CH',
    '', '', '', '', '', '', '', extra.amount ?? '59.00', 'CHF', 'S', 'Anna Beispiel', 'Testweg', '2', '8000', 'Zürich', 'CH', ...(extra.ref ?? ['QRR', QRR]), extra.message ?? '', 'EPD',
].join('\n');
const doc = (text: string, extra: Partial<BillDocument> = {}): BillDocument => ({
    asn: 7, sha256: '', date: '2026-12-01', docType: 'INVOICE', correspondent: 'Muster Telecom AG', currency: 'CHF', amountMinor: 5900n, qrrReference: null, iban: null,
    tags: [], storagePath: '', status: 'A', sourceFile: '', text, ...extra,
});

test('reads who to pay from the QR code', () => {
    assert.deepEqual(readPayment(doc(`Rechnung\nIBAN ${IBAN}\n${qrCode()}`), [OWN]), {
        payment: {
            iban: QR_IBAN, referenceType: 'QRR', reference: QRR, name: 'Muster & Söhne AG', message: null,
            address: { street: 'Bahnhofstrasse', building: '1a', postCode: '8001', town: 'Zürich', country: 'CH' },
        },
        payer: 'Anna Beispiel',
    });
    const combined = readPayment(doc(qrCode({ type: 'K', street: 'Bahnhofstrasse 1a', building: '8001 Zürich' })), []);
    assert.deepEqual('payment' in combined && combined.payment.address, { street: 'Bahnhofstrasse 1a', building: '', postCode: '8001', town: 'Zürich', country: 'CH' });
    const message = readPayment(doc(qrCode({ iban: IBAN, ref: ['NON', ''], message: 'Mitgliederbeitrag 2027' })), []);
    assert.deepEqual('payment' in message && [message.payment.referenceType, message.payment.reference, message.payment.message], ['NON', null, 'Mitgliederbeitrag 2027']);
    const open = readPayment(doc(qrCode({ amount: '' })), []);
    assert.ok('payment' in open, 'the QR code may leave the amount open');
});

test('says why a bill cannot be paid', () => {
    const problem = (text: string, extra: Partial<BillDocument> = {}) => {
        const result = readPayment(doc(text, extra), [OWN]);
        return 'problem' in result ? result.problem : null;
    };
    assert.equal(problem(qrCode({ amount: '95.00' })), 'AMOUNT_DIFFERS');
    assert.equal(problem(qrCode(), { currency: 'EUR' }), 'AMOUNT_DIFFERS');
    assert.equal(problem(qrCode({ amount: '0.00' })), 'NOT_FOR_PAYMENT', 'such bills are already paid another way');
    assert.equal(problem(qrCode({ iban: OWN, ref: ['NON', ''] })), 'NO_ACCOUNT', 'your own account');
    assert.equal(problem('Rechnung CHF 59.00'), 'NO_ACCOUNT');
    assert.equal(problem(`Belastung von ${OWN}`), 'NO_ACCOUNT');
    assert.equal(problem(`IBAN ${IBAN}\nIBAN CH1000230230987654321`), 'SEVERAL_ACCOUNTS');
});

test('without a QR code, one printed account is enough', () => {
    const plain = readPayment(doc(`Rechnungsnummer: RE-2026-77\nIhr Konto ${OWN}\nIBAN ${IBAN.replace(/(.{4})(?=.)/g, '$1 ')}`), [OWN]);
    assert.deepEqual(plain, { payment: { iban: IBAN, referenceType: 'NON', reference: null, name: 'Muster Telecom AG', address: null, message: 'RE-2026-77' }, payer: null });
    const slip = readPayment(doc(`IBAN ${QR_IBAN}`, { qrrReference: QRR }), []);
    assert.deepEqual('payment' in slip && [slip.payment.referenceType, slip.payment.reference], ['QRR', QRR]);
});

test('writes the payment file', () => {
    const address = { street: 'Bahnhofstrasse', building: '1a', postCode: '8001', town: 'Zürich', country: 'CH' };
    const base = { currency: 'CHF', payOn: '2027-01-08', message: null, address: null } as const;
    const xml = buildPaymentFile({
        id: 'SL-20261229-153012-1A2B', createdAt: new Date(2026, 11, 29, 15, 30, 12), payer: 'Anna Beispiel', iban: OWN, count: 4, sumMinor: 123456n,
        payments: [
            { ...base, no: 7, amountMinor: 5900n, iban: QR_IBAN, referenceType: 'QRR', reference: QRR, name: 'Muster & Söhne <AG>', address, message: 'Dezember' },
            { ...base, no: 8, amountMinor: 100000n, iban: IBAN, referenceType: 'SCOR', reference: SCOR, name: `Lange${'x'.repeat(100)}` },
            { ...base, no: 9, amountMinor: 17455n, iban: IBAN, referenceType: 'NON', reference: null, name: 'Łódź’s\u00a0Laden 漢', message: 'Rechnung\n12' },
            { ...base, no: 10, amountMinor: 101n, currency: 'EUR', iban: IBAN, referenceType: 'NON', reference: null, name: 'Muster', address: { ...address, town: '' } },
        ],
    });
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09">'));
    const one = (pattern: RegExp) => xml.replace(/>\s+</g, '><').match(pattern)?.[1];
    assert.equal(one(/<GrpHdr>(.*?)<InitgPty>/), '<MsgId>SL-20261229-153012-1A2B</MsgId><CreDtTm>2026-12-29T15:30:12</CreDtTm><NbOfTxs>4</NbOfTxs><CtrlSum>1234.56</CtrlSum>');
    assert.equal(xml.match(/<PmtInf>/g)?.length, 2, 'one group per currency and day');
    assert.equal(
        one(/<PmtInf>(.*?)<CdtTrfTxInf>/),
        '<PmtInfId>SL-20261229-153012-1A2B-1</PmtInfId><PmtMtd>TRF</PmtMtd><BtchBookg>false</BtchBookg><NbOfTxs>3</NbOfTxs><CtrlSum>1233.55</CtrlSum><ReqdExctnDt><Dt>2027-01-08</Dt></ReqdExctnDt>' +
            `<Dbtr><Nm>Anna Beispiel</Nm></Dbtr><DbtrAcct><Id><IBAN>${OWN}</IBAN></Id></DbtrAcct><DbtrAgt><FinInstnId><ClrSysMmbId><ClrSysId><Cd>CHBCC</Cd></ClrSysId><MmbId>762</MmbId></ClrSysMmbId></FinInstnId></DbtrAgt>`,
    );
    assert.equal(
        one(/<CdtTrfTxInf>(.*?)<\/CdtTrfTxInf>/),
        '<PmtId><InstrId>SL-20261229-153012-1A2B-7</InstrId><EndToEndId>ASN-000007</EndToEndId></PmtId><Amt><InstdAmt Ccy="CHF">59.00</InstdAmt></Amt>' +
            '<Cdtr><Nm>Muster &amp; Söhne &lt;AG&gt;</Nm><PstlAdr><StrtNm>Bahnhofstrasse</StrtNm><BldgNb>1a</BldgNb><PstCd>8001</PstCd><TwnNm>Zürich</TwnNm><Ctry>CH</Ctry></PstlAdr></Cdtr>' +
            `<CdtrAcct><Id><IBAN>${QR_IBAN}</IBAN></Id></CdtrAcct><RmtInf><Strd><CdtrRefInf><Tp><CdOrPrtry><Prtry>QRR</Prtry></CdOrPrtry></Tp><Ref>${QRR}</Ref></CdtrRefInf><AddtlRmtInf>Dezember</AddtlRmtInf></Strd></RmtInf>`,
    );
    assert.match(xml, new RegExp(`<Cd>SCOR</Cd>\\s*</CdOrPrtry>\\s*</Tp>\\s*<Ref>${SCOR}</Ref>`));
    assert.match(xml, new RegExp(`<Nm>Lange${'x'.repeat(65)}</Nm>`), 'names have at most 70 characters');
    assert.match(xml, /<Nm>Łódź's Laden<\/Nm>/, 'characters the banks do not take are left out');
    assert.match(xml, /<Ustrd>Rechnung 12<\/Ustrd>/);
    assert.equal(xml.match(/<PstlAdr>/g)?.length, 1, 'an address without a town is left out');
    assert.doesNotMatch(xml, /<(\w+)>\s*<\/\1>/, 'no empty elements');
    for (const [, id] of xml.matchAll(/<(?:MsgId|PmtInfId|InstrId|EndToEndId)>(.*?)</g)) assert.match(id, /^[A-Za-z0-9-]{1,35}$/);
});

test('the server makes a payment file from the chosen bills', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'payments-'));
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault'), importsDir: join(process.cwd(), 'fixtures', 'bank-imports'), inboxDir: join(dir, 'none') });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const send = async (method: string, path: string, body?: unknown): Promise<any> => {
        const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, ...(await res.json()) };
    };
    const upload = async (filename: string, text: string) => (await send('POST', '/upload/document', { filename, contentBase64: Buffer.from(text).toString('base64') })).document.asn as number;
    const bill = async (asn: number) => (await send('GET', '/bills')).bills.find((b: any) => b.asn === asn);
    try {
        const day = localDate();
        const good = await upload('rechnung-1.txt', `Muster & Söhne AG\nRechnung\nRechnungsdatum ${day}\nZahlbar innert 30 Tagen\nTotal CHF 59.00\n${qrCode({ ref: ['QRR', UNPAID_QRR] })}`);
        const noAccount = await upload('rechnung-2.txt', `Beispiel Garage\nRechnung\nRechnungsdatum ${day}\nZahlbar innert 30 Tagen\nTotal CHF 80.00`);

        const list = await send('GET', '/bills');
        assert.ok(list.payFrom.some((a: any) => a.iban === OWN && a.bank === 'Zürcher Kantonalbank'));
        assert.equal(list.payer, 'Anna Beispiel');
        assert.deepEqual([(await bill(good)).problem, (await bill(good)).paymentFileOn], [null, null]);
        assert.equal((await bill(noAccount)).problem, 'NO_ACCOUNT');

        const order = { bills: [good], iban: OWN, payer: 'Anna Beispiel', when: 'NOW' };
        for (const wrong of [{ bills: [] }, { bills: [good, noAccount] }, { bills: [good, 999] }, { bills: [good, good] }, { bills: 'all' }, { iban: IBAN }, { iban: QR_IBAN }, { payer: ' ' }, { when: 'LATER' }]) {
            const res = await send('POST', '/payment-file', { ...order, ...wrong });
            assert.equal(res.status, 400, JSON.stringify(wrong));
            assert.equal(res.xml, undefined);
        }
        assert.equal((await bill(good)).paymentFileOn, null, 'nothing is noted when no file was made');

        const made = await send('POST', '/payment-file', order);
        assert.equal(made.status, 200);
        assert.equal(made.filename, `payments-${day}.xml`);
        assert.deepEqual([made.payments, made.totals], [1, [{ currency: 'CHF', payments: 1, amountSwiss: '59.00' }]]);
        assert.match(made.xml, new RegExp(`<Dt>${day}</Dt>`));
        assert.match(made.xml, new RegExp(`<Ref>${UNPAID_QRR}</Ref>`));
        assert.deepEqual([(await bill(good)).status, (await bill(good)).paymentFileOn], ['OPEN', day], 'only a real payment makes it paid');

        assert.equal((await send('POST', '/payment-file', order)).status, 409, 'not twice by accident');
        const again = await send('POST', '/payment-file', { ...order, again: [good], when: 'DUE' });
        assert.equal(again.status, 200);
        const id = (xml: string) => /<MsgId>(.*?)</.exec(xml)?.[1];
        assert.notEqual(id(again.xml), id(made.xml));

        const { entries } = await send('GET', '/audit');
        assert.ok(entries.some((e: any) => e.action === 'create_payment_file' && e.details.bills.join() === String(good) && e.details.id === id(made.xml)));
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
