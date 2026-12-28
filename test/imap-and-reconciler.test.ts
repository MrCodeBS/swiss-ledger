import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ingestAllBankFolders } from '../src/connectors/camt053-folder.ts';
import { parseBankEmailAlert } from '../src/connectors/imap-alert-parser.ts';
import { reconcilePendingWithBooked } from '../src/connectors/reconciler.ts';

test('parses detailed ZKB debit alert as PENDING and reconciles it to BOOKED CAMT.053 entry', async () => {
    const rawZkbAlert = readFileSync('fixtures/emails/zkb-debit-alert.eml', 'utf8');
    const parsed = parseBankEmailAlert(rawZkbAlert, 'fixtures/emails/zkb-debit-alert.eml');

    assert.equal(parsed.kind, 'detailed_alert');
    assert.equal(parsed.bankId, 'zkb');
    assert.equal(parsed.transaction.bookingStatus, 'PENDING');
    assert.equal(parsed.transaction.amountMinor, 34280n);
    assert.equal(parsed.transaction.creditDebit, 'DBIT');
    assert.equal(parsed.transaction.accountIban, 'CH9300762011623852957');

    const statements = await ingestAllBankFolders('fixtures/bank-imports');
    const booked = statements.flatMap((s) => s.transactions);

    const report = reconcilePendingWithBooked([parsed.transaction], booked);
    assert.equal(report.matched.length, 1);
    assert.equal(report.remainingPending.length, 0);
    assert.equal(report.matched[0].booked.acctSvcrRef, 'ZKB-REF-20261104-8812');
    assert.equal(report.unalertedBooked.length, booked.length - 1);
});

test('parses privacy-filtered UBS notification as statement_ready flag', () => {
    const rawUbsAlert = readFileSync('fixtures/emails/ubs-statement-ready.eml', 'utf8');
    const parsed = parseBankEmailAlert(rawUbsAlert, 'fixtures/emails/ubs-statement-ready.eml');

    assert.equal(parsed.kind, 'statement_ready');
    assert.equal(parsed.bankId, 'ubs');
    assert.equal(parsed.receivedDate, '2026-11-30');
});
