import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { classifyAndExtractDocument } from '../src/dms/classifier.ts';
import { findEmbeddedQrBillPayload } from '../src/dms/extractor.ts';
import { readInvoice } from '../src/dms/invoice-extractor.ts';
import { parseSwissQrBillPayload } from '../src/dms/qr-bill-parser.ts';
import { countPixels, readDocumentText } from '../src/dms/qr-image-reader.ts';
import type { DmsDocument } from '../src/dms/vault.ts';

const photo = readFileSync('test/files/qr-invoice.jpg');
const pdf = readFileSync('test/files/qr-invoice.pdf');
const hasPdfTools = spawnSync('pdftoppm', ['-v']).error === undefined;
const doc = { asn: 1, docType: 'INVOICE', currency: 'CHF', amountMinor: 0n, qrrReference: null, iban: null } as unknown as DmsDocument;

function checkSampleBill(text: string): void {
    const payload = findEmbeddedQrBillPayload(text);
    assert.ok(payload, 'no QR-bill found');
    const bill = parseSwissQrBillPayload(payload);
    assert.equal(bill.creditorName, 'Elektro Müller GmbH');
    assert.equal(bill.iban, 'CH4431999123000889012');
    assert.equal(bill.amountMinor, 34280n);
    assert.equal(bill.reference, '210000000003139471430009017');
    assert.equal(bill.unstructuredMessage, 'Reparatur Küche');
}

test('reads the QR-bill in a tilted photo and fills in the document', async () => {
    const text = await readDocumentText(photo, 'IMG_2041.JPG');
    checkSampleBill(text);

    const found = classifyAndExtractDocument({ filename: 'IMG_2041.JPG', text, rawBytes: photo });
    assert.equal(found.docType, 'INVOICE');
    assert.equal(found.correspondent, 'Elektro Müller GmbH');
    assert.equal(found.amountMinor, 34280n);
    assert.equal(found.qrrReference, '210000000003139471430009017');
});

test('reads the QR-bill on the second page of a PDF', { skip: !hasPdfTools && 'pdftoppm is not installed' }, async () => {
    const text = await readDocumentText(pdf, 'rechnung.pdf');
    checkSampleBill(text);
    assert.match(text, /Rechnungsnummer: EM-2026-114/);

    const { invoice, unchecked } = readInvoice(doc, text);
    assert.equal(invoice.hasQr, true);
    assert.equal(invoice.totalMinor, invoice.qrTotalMinor);
    assert.equal(invoice.iban, invoice.qrIban);
    assert.ok(!unchecked.includes('QR'));
});

test('damaged, oversized and mislabelled images are skipped without an error', async () => {
    assert.equal(findEmbeddedQrBillPayload(await readDocumentText(photo.subarray(0, 3000), 'cut.jpg')), null);
    assert.equal(findEmbeddedQrBillPayload(await readDocumentText(Buffer.from('not an image'), 'a.png')), null);

    const huge = Buffer.alloc(33);
    huge.write('\x89PNG\r\n\x1a\n', 'latin1');
    huge.writeUInt32BE(60_000, 16);
    huge.writeUInt32BE(60_000, 20);
    assert.equal(countPixels(huge), 3_600_000_000);
    assert.equal(findEmbeddedQrBillPayload(await readDocumentText(huge, 'huge.png')), null);

    assert.ok((countPixels(photo) ?? 0) > 1_000_000);
    checkSampleBill(await readDocumentText(photo, 'good-after-bad.jpg'));
});

test('without a total line the printed QR amount wins, but a different one is still noticed', async () => {
    const payload = findEmbeddedQrBillPayload(await readDocumentText(photo, 'a.jpg'));
    const matching = readInvoice(doc, `Kaution CHF 900.00\nBitte zahlen CHF 342.80\n${payload}`).invoice;
    assert.equal(matching.totalMinor, 34280n);

    const different = readInvoice(doc, `Bitte zahlen CHF 142.80\n${payload}`).invoice;
    assert.equal(different.totalMinor, 14280n);
    assert.equal(different.qrTotalMinor, 34280n);

    const labelled = readInvoice(doc, `Rechnungsbetrag CHF 142.80\nCHF 342.80\n${payload}`).invoice;
    assert.equal(labelled.totalMinor, 14280n);
});
