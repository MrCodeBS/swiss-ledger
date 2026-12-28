import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
    formatInvoicesAsFixedWidthBatch,
    INVREC_RECORD_LENGTH,
    triageInvoicesWithCobol,
} from '../src/cobol/invoice-format.ts';
import type { ExtractedInvoice } from '../src/domain/invoice-triage.ts';
import { validateIbanMod97, validateSwissUidMod11 } from '../src/domain/swiss-validators.ts';

const SAMPLE_INVOICES: ExtractedInvoice[] = [
    {
        id: 'INV-001',
        invoiceNumber: 'EWZ-2026-1104',
        vendorUid: 'CHE-105.805.649',
        iban: 'CH4431999123000889012',
        currency: 'CHF',
        subtotalMinor: 31711n,
        vatMinor: 2569n,
        totalMinor: 34280n,
        issueDate: '2026-10-20',
        dueDate: '2026-11-19',
        hasQr: true,
        qrIban: 'CH4431999123000889012',
        qrTotalMinor: 34280n,
        qrrReference: '210000000003139471430009017',
    },
    {
        id: 'INV-002',
        invoiceNumber: 'RE-2026-002',
        vendorUid: 'CHE-105.805.649',
        iban: 'CH4531999123000889012',
        currency: 'CHF',
        subtotalMinor: 10000n,
        vatMinor: 810n,
        totalMinor: 10810n,
        issueDate: '2026-11-01',
        dueDate: '2026-11-30',
        hasQr: false,
        qrIban: null,
        qrTotalMinor: null,
        qrrReference: null,
    },
    {
        id: 'INV-003',
        invoiceNumber: 'RE-2026-003',
        vendorUid: 'CHE-105.805.648',
        iban: 'CH9300762011623852957',
        currency: 'CHF',
        subtotalMinor: 10000n,
        vatMinor: 810n,
        totalMinor: 10810n,
        issueDate: '2026-11-01',
        dueDate: '2026-11-30',
        hasQr: false,
        qrIban: null,
        qrTotalMinor: null,
        qrrReference: null,
    },
    {
        id: 'INV-004',
        invoiceNumber: 'RE-2026-004',
        vendorUid: 'CHE-105.805.649',
        iban: 'CH9300762011623852957',
        currency: 'CHF',
        subtotalMinor: 10000n,
        vatMinor: 810n,
        totalMinor: 10910n,
        issueDate: '2026-11-01',
        dueDate: '2026-11-30',
        hasQr: false,
        qrIban: null,
        qrTotalMinor: null,
        qrrReference: null,
    },
    {
        id: 'INV-005',
        invoiceNumber: 'RE-2026-005',
        vendorUid: 'CHE-105.805.649',
        iban: 'CH4431999123000889012',
        currency: 'CHF',
        subtotalMinor: 20000n,
        vatMinor: 1620n,
        totalMinor: 21620n,
        issueDate: '2026-11-01',
        dueDate: '2026-11-30',
        hasQr: true,
        qrIban: 'CH4431999123000889012',
        qrTotalMinor: 29900n,
        qrrReference: '210000000003139471430009017',
    },
    {
        id: 'INV-006',
        invoiceNumber: 'RE-2026-006',
        vendorUid: 'CHE-395.345.924',
        iban: 'CH9300762011623852957',
        currency: 'CHF',
        subtotalMinor: 5000n,
        vatMinor: 405n,
        totalMinor: 5405n,
        issueDate: '2026-11-01',
        dueDate: '2026-11-30',
        hasQr: false,
        qrIban: null,
        qrTotalMinor: null,
        qrrReference: null,
    },
];

test('validates ISO 13616 IBAN Mod-97 and Swiss BFS UID Mod-11 check digits', () => {
    assert.equal(validateIbanMod97('CH93 0076 2011 6238 5295 7'), true);
    assert.equal(validateIbanMod97('DE89 3704 0044 0532 0130 00'), true);
    assert.equal(validateIbanMod97('GB29 NWBK 6016 1331 9268 19'), true);
    assert.equal(validateIbanMod97('CH94 0076 2011 6238 5295 7'), false);

    assert.equal(validateSwissUidMod11('CHE-105.805.649'), true);
    assert.equal(validateSwissUidMod11('CHE-395.345.924'), true);
    assert.equal(validateSwissUidMod11('CHE-105.805.648'), false);
    assert.equal(validateSwissUidMod11('DE123456789'), false);
});

test('formats extracted invoices into exact 220-byte INVREC.cpy records matching sample_invoices.dat', () => {
    const batch = formatInvoicesAsFixedWidthBatch(SAMPLE_INVOICES);
    const lines = batch.replace(/\r?\n$/, '').split('\n');
    assert.equal(lines.length, 6);

    for (const line of lines) {
        assert.equal(line.length, INVREC_RECORD_LENGTH);
    }

    const expected = readFileSync('services/cobol-ledger/test/sample_invoices.dat', 'utf8').replaceAll('\r\n', '\n');
    assert.equal(batch, expected);
});

test('triage engine enforces all 8 deterministic rules and flags checksum reread cases', () => {
    const blacklist = {
        ibans: ['DE89370400440532013000'],
        uids: ['CHE-395.345.924'],
    };
    const paid = [
        { qrrReference: '310000000000000000001234566', vendorUid: 'CHE-105.805.649', invoiceNumber: 'RE-2026-PAID-001' },
    ];

    const report = triageInvoicesWithCobol(SAMPLE_INVOICES, blacklist, paid);
    assert.equal(report.totalInvoices, 6);
    assert.equal(report.payCount, 1);
    assert.equal(report.notPayCount, 5);
    assert.equal(report.rereadCount, 2);

    assert.deepEqual(
        report.decisions.map((d) => [d.invoiceId, d.decision, d.reason, d.rereadRequired]),
        [
            ['INV-001', 'PAY', 'OK', false],
            ['INV-002', 'NOT_PAY', 'INVALID_IBAN', true],
            ['INV-003', 'NOT_PAY', 'INVALID_UID', true],
            ['INV-004', 'NOT_PAY', 'VAT_MATH_MISMATCH', false],
            ['INV-005', 'NOT_PAY', 'QR_TEXT_MISMATCH', false],
            ['INV-006', 'NOT_PAY', 'BLACKLISTED', false],
        ],
    );

    const extraCases: ExtractedInvoice[] = [
        {
            ...SAMPLE_INVOICES[0],
            id: 'INV-007',
            qrrReference: '210000000003139471430009018',
        },
        {
            ...SAMPLE_INVOICES[0],
            id: 'INV-008',
            qrrReference: null,
            hasQr: false,
            qrIban: null,
            qrTotalMinor: null,
            issueDate: '2026-11-20',
            dueDate: '2026-11-10',
        },
        {
            ...SAMPLE_INVOICES[0],
            id: 'INV-009',
            invoiceNumber: 'RE-2026-PAID-001',
            qrrReference: '310000000000000000001234566',
        },
    ];
    const extraReport = triageInvoicesWithCobol(extraCases, blacklist, paid);
    assert.deepEqual(
        extraReport.decisions.map((d) => [d.invoiceId, d.reason, d.rereadRequired]),
        [
            ['INV-007', 'INVALID_QRR', true],
            ['INV-008', 'DUE_BEFORE_ISSUE', false],
            ['INV-009', 'DUPLICATE_INVOICE', false],
        ],
    );
});

test('invoices above 5000 wait for approval unless there is a more serious problem', () => {
    const invoice = (id: string, totalMinor: bigint, currency: 'CHF' | 'EUR' = 'CHF'): ExtractedInvoice => ({
        ...SAMPLE_INVOICES[0],
        id,
        invoiceNumber: id,
        currency,
        subtotalMinor: totalMinor,
        vatMinor: 0n,
        totalMinor,
        hasQr: false,
        qrIban: null,
        qrTotalMinor: null,
        qrrReference: null,
    });
    const paid = [{ vendorUid: SAMPLE_INVOICES[0].vendorUid, invoiceNumber: 'PAID' }];
    const report = triageInvoicesWithCobol(
        [
            invoice('BELOW', 499_999n),
            invoice('EXACT', 500_000n),
            invoice('ABOVE', 500_001n),
            invoice('PAID', 900_000n),
            invoice('EURO', 900_000n, 'EUR'),
        ],
        undefined,
        paid,
    );
    assert.deepEqual(
        report.decisions.map((d) => [d.invoiceId, d.decision, d.reason, d.rereadRequired]),
        [
            ['BELOW', 'PAY', 'OK', false],
            ['EXACT', 'PAY', 'OK', false],
            ['ABOVE', 'NOT_PAY', 'AMOUNT_OVER_LIMIT', false],
            ['PAID', 'NOT_PAY', 'DUPLICATE_INVOICE', false],
            ['EURO', 'NOT_PAY', 'AMOUNT_OVER_LIMIT', false],
        ],
    );
});
