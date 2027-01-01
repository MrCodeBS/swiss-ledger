import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkAuditLog } from '../src/audit/audit-log.ts';
import { rollupStatementWithCobol } from '../src/cobol/client.ts';
import { triageInvoicesWithCobol } from '../src/cobol/invoice-format.ts';
import { parseCamt053Xml } from '../src/connectors/camt053-parser.ts';
import { parseRevolut } from '../src/connectors/revolut-parser.ts';
import { createVaultRepository, SEED_TRIAGE_INVOICES } from '../src/db/factory.ts';
import type { VaultRepository } from '../src/db/repository.ts';
import type { InsurancePolicy } from '../src/insurance/policy.ts';
import { type GuessedField, matchDmsTransactionsWithCobol, scanInboxDocuments } from '../src/dms/vault.ts';

async function runRepositoryContractSuite(repo: VaultRepository): Promise<void> {
    await repo.init();

    const zkbXml = readFileSync('fixtures/bank-imports/zkb/2026-11-zkb-camt053.xml', 'utf8');
    const zkbStmt = parseCamt053Xml(zkbXml, 'zkb', 'zkb-test.xml');
    const zkbRollup = rollupStatementWithCobol(zkbStmt);

    const firstUpsert = await repo.upsertStatement(zkbStmt, zkbRollup.balanced);
    assert.equal(firstUpsert.duplicate, false);
    assert.equal(firstUpsert.insertedTransactions, 2);

    const dupUpsert = await repo.upsertStatement(zkbStmt, zkbRollup.balanced);
    assert.equal(dupUpsert.duplicate, true);
    assert.equal(dupUpsert.insertedTransactions, 0);

    const accounts = await repo.listAccounts();
    assert.ok(accounts.some((a) => a.iban === 'CH9300762011623852957' && a.closingBalanceMinor === 384270n));

    // Revolut has no IBAN, and an older file must not replace a newer balance.
    const revolut = (date: string, balance: string) => parseRevolut(Buffer.from(
        `Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance\nCARD_PAYMENT,Current,${date} 09:00:00,${date} 10:00:00,Bar,-5.00,0.00,USD,COMPLETED,${balance}`,
    ), 'revolut.csv').statement;
    for (const [date, balance] of [['2026-11-03', '95.00'], ['2026-10-03', '40.00']]) assert.equal((await repo.upsertStatement(revolut(date, balance), true)).insertedTransactions, 1);
    const revolutAccount = (await repo.listAccounts()).find((a) => a.bankId === 'revolut');
    assert.deepEqual([revolutAccount?.iban, revolutAccount?.closingBalanceMinor, revolutAccount?.balanceAsOf, revolutAccount?.txCount], ['REVOLUT-USD', 9500n, '2026-11-03', 2]);

    // Entries can be taken out again when a better file replaces them.
    const own = (await repo.listTransactions()).filter((t) => t.bankId === 'revolut');
    await repo.deleteTransactions('REVOLUT-USD', [own[0].acctSvcrRef]);
    await repo.deleteTransactions('CH9300762011623852957', [own[1].acctSvcrRef]);
    assert.deepEqual((await repo.listTransactions()).filter((t) => t.bankId === 'revolut').map((t) => t.acctSvcrRef), [own[1].acctSvcrRef]);

    const docs = scanInboxDocuments('fixtures/dms-inbox');
    const docRes = await repo.insertDocuments(docs);
    assert.equal(docRes.insertedCount, 3);
    assert.equal(docRes.duplicatesSkipped, 0);
    assert.deepEqual(
        docRes.documents.map((d) => d.asn),
        [1, 2, 3],
    );

    const dupDocRes = await repo.insertDocuments(docs);
    assert.equal(dupDocRes.insertedCount, 0);
    assert.equal(dupDocRes.duplicatesSkipped, 3);

    const search = await repo.searchDocuments('EWZ');
    assert.equal(search.documents.length, 1);
    assert.equal(search.totalMinor, 34280n);

    assert.deepEqual((await repo.listDocumentsWithoutText()).map((d) => d.asn), [3, 2, 1]);
    assert.equal(await repo.getDocumentText(1), null);
    await repo.saveDocumentText(1, 'Garantie 24 Monate\nKaffee-\nmaschine, Zürich\0');
    await repo.saveDocumentText(1, 'Garantie 24 Monate\nKaffeema-\nschine, Zürich\0');
    await repo.saveDocumentText(2, "100%_\\ Ökostrom CHF 1'234.50");
    const asnsFor = async (q: string) => (await repo.searchDocuments(q)).documents.map((d) => d.asn).sort();
    for (const q of ['garantie zurich', 'ZUERICH coop', 'kaffeemaschine', '"24 monate"']) assert.deepEqual(await asnsFor(q), [1], q);
    for (const q of ['1234.50', '100%_\\', 'oekostrom', '342.80']) assert.deepEqual(await asnsFor(q), [2], q);
    for (const q of ['garantie ewz', '"monate 24"', "' OR 1=1 --"]) assert.deepEqual(await asnsFor(q), [], q);
    assert.deepEqual([...(await repo.searchDocuments('garantie')).snippets], [[1, 'Garantie 24 Monate']]);
    assert.deepEqual((await repo.listDocumentsWithoutText()).map((d) => d.asn), [3]);
    assert.deepEqual([...(await repo.listEmptyTexts())], []);

    const storedDoc = await repo.getDocumentByAsn(2);
    assert.ok(storedDoc);
    assert.equal(storedDoc.correspondent, 'EWZ Elektrizitätswerk');

    // Tags must survive single-document reads and edits that do not touch them,
    // even when the text excerpt contains commas.
    const letter = { ...docs[0], sha256: 'f'.repeat(64), tags: ['2026', 'tax'], excerpt: 'Steueramt Zuerich, Frist 31.03.2027' };
    const { asn } = (await repo.insertDocuments([letter])).documents[0];
    assert.deepEqual((await repo.getDocumentByAsn(asn))?.tags, ['2026', 'tax']);
    assert.deepEqual((await repo.insertDocuments([letter])).documents[0].tags, ['2026', 'tax']);
    const existing = await repo.getDocumentByAsn(asn);
    const edited = await repo.updateDocumentMetadata(asn, { docType: 'GOVERNMENT', tags: existing?.tags });
    assert.equal(edited?.docType, 'GOVERNMENT');
    assert.deepEqual(edited?.tags, ['2026', 'tax']);
    assert.equal(edited?.excerpt, letter.excerpt);
    const corrected = await repo.updateDocumentMetadata(asn, { date: '2027-03-31', currency: 'EUR', amountMinor: 1995n });
    assert.deepEqual([corrected?.date, corrected?.currency, corrected?.amountMinor, corrected?.docType], ['2027-03-31', 'EUR', 1995n, 'GOVERNMENT']);

    assert.deepEqual([corrected?.paymentStatus, corrected?.paidOn], [null, null]);
    await repo.updateDocumentMetadata(asn, { paymentStatus: 'PAID', paidOn: '2027-03-30' });
    const paid = await repo.updateDocumentMetadata(asn, { docType: 'TAX' });
    assert.deepEqual([paid?.paymentStatus, paid?.paidOn], ['PAID', '2027-03-30']);
    const unpaid = await repo.updateDocumentMetadata(asn, { docType: 'GOVERNMENT', paymentStatus: null, paidOn: null });
    assert.deepEqual([unpaid?.paymentStatus, unpaid?.paidOn], [null, null]);
    assert.equal(unpaid?.paymentFileOn, null);
    await repo.updateDocumentMetadata(asn, { paymentFileOn: '2027-04-01' });
    assert.equal((await repo.updateDocumentMetadata(asn, { docType: 'TAX' }))?.paymentFileOn, '2027-04-01');
    await repo.updateDocumentMetadata(asn, { docType: 'GOVERNMENT' });

    const match = matchDmsTransactionsWithCobol(docRes.documents, [zkbStmt]);
    await repo.saveLinks(match.links);
    const links = await repo.listLinks();
    assert.ok(links.length >= 2);
    await repo.removeLinks(links[0].asn);
    assert.ok(!(await repo.listLinks()).some((l) => l.asn === links[0].asn));

    const triage = triageInvoicesWithCobol(SEED_TRIAGE_INVOICES);
    await repo.upsertInvoiceDecisions(SEED_TRIAGE_INVOICES, triage.decisions);
    const updated = await repo.updateInvoiceDecision('INV-002', 'PAY', 'OK');
    assert.ok(updated);
    assert.equal(updated.decision, 'PAY');
    assert.equal(updated.reason, 'OK');

    await repo.upsertInvoiceDecisions(
        [{ ...SEED_TRIAGE_INVOICES[0], id: 'ASN-000099' }],
        [{ invoiceId: 'ASN-000099', decision: 'NOT_PAY', reason: 'REGISTER_MISMATCH', rereadRequired: false, unchecked: ['VAT', 'QR'], registerStatus: 'NAME_DIFFERS', registerName: 'Zürich AG' }],
    );
    const stored = (await repo.listInvoiceDecisions()).find((c) => c.invoiceId === 'ASN-000099');
    assert.deepEqual([stored?.unchecked, stored?.registerStatus, stored?.registerName], [['VAT', 'QR'], 'NAME_DIFFERS', 'Zürich AG']);

    const policy: InsurancePolicy = {
        id: '11111111-2222-4333-8444-555555555555',
        docAsn: 1,
        kind: 'HOUSEHOLD',
        insurer: 'Zürich Muster AG',
        person: 'Zoë Muster',
        policyNumber: 'HR 1',
        coverage: 'Hausrat\nGlas',
        currency: 'CHF',
        deductibleMinor: 20000n,
        premiumMinor: 31240n,
        premiumPeriod: 'YEAR',
        endDate: '2027-12-31',
        cancelBy: '2027-09-30',
        items: [
            { name: 'Glas, "Küche"', covered: true, limitMinor: 300000n, deductibleMinor: 20000n },
            { name: 'Erdbeben', covered: false, limitMinor: null, deductibleMinor: null },
        ],
    };
    const empty: InsurancePolicy = {
        id: '00000000-2222-4333-8444-555555555555', docAsn: null, kind: 'OTHER', insurer: 'A', person: null, policyNumber: null, coverage: null,
        currency: 'EUR', deductibleMinor: null, premiumMinor: null, premiumPeriod: null, endDate: null, cancelBy: null, items: [],
    };
    await repo.savePolicy(empty);
    await repo.savePolicy(policy);
    await repo.savePolicy({ ...policy, deductibleMinor: 50000n });
    assert.deepEqual(await repo.listPolicies(), [{ ...policy, deductibleMinor: 50000n }, empty]);

    // What was decided about each document. Deleting a policy keeps the decision.
    await repo.savePolicyDocument(1, policy.id);
    await repo.savePolicyDocument(2, policy.id);
    await repo.savePolicyDocument(2, null);
    assert.deepEqual(await repo.listPolicyDocuments(), [{ asn: 1, policyId: policy.id }, { asn: 2, policyId: null }]);
    assert.equal(await repo.deletePolicy(policy.id), true);
    assert.deepEqual(await repo.listPolicyDocuments(), [{ asn: 1, policyId: null }, { asn: 2, policyId: null }]);
    assert.equal(await repo.deletePolicy(policy.id), false);
    assert.deepEqual(await repo.listPolicies(), [empty]);

    // Trash: hidden, restored, then deleted for good without reusing the number.
    await repo.savePolicy({ ...empty, docAsn: asn });
    await repo.savePolicyDocument(asn, empty.id);
    await repo.saveDocumentText(asn, 'Steueramt');
    await repo.upsertInvoiceDecisions([{ ...SEED_TRIAGE_INVOICES[0], id: `ASN-${String(asn).padStart(6, '0')}` }], [{ invoiceId: `ASN-${String(asn).padStart(6, '0')}`, decision: 'PAY', reason: 'OK', rereadRequired: false }]);
    const checks = (await repo.listInvoiceDecisions()).length;
    const before = (await repo.searchDocuments('')).documents.length;
    assert.equal(await repo.deleteTrashedDocument(asn), false, 'only from the trash');
    assert.equal(await repo.trashDocument(asn), true);
    assert.equal(await repo.trashDocument(asn), false);
    assert.equal(await repo.getDocumentByAsn(asn), null);
    assert.equal((await repo.searchDocuments('')).documents.length, before - 1);
    assert.equal((await repo.listInvoiceDecisions()).length, checks - 1);
    assert.equal((await repo.listCategoryCounts()).GOVERNMENT, undefined);
    assert.deepEqual((await repo.listTrash()).map((d) => [d.asn, d.tags, /^\d{4}-.*Z$/.test(d.deletedAt)]), [[asn, ['2026', 'tax'], true]]);
    const back = await repo.insertDocuments([letter]);
    assert.deepEqual([back.restored, back.duplicatesSkipped, back.documents[0].asn], [[asn], 1, asn]);
    assert.equal(await repo.restoreDocument(asn), null);
    await repo.trashDocument(asn);
    assert.equal((await repo.restoreDocument(asn))?.asn, asn);
    await repo.trashDocument(asn);
    assert.equal(await repo.deleteTrashedDocument(asn), true);
    assert.deepEqual(await repo.listTrash(), []);
    assert.equal(await repo.getDocumentText(asn), null);
    assert.equal((await repo.listInvoiceDecisions()).length, checks - 1);
    assert.deepEqual(await repo.listPolicies(), [empty]);
    assert.ok(!(await repo.listPolicyDocuments()).some((d) => d.asn === asn));
    const next = await repo.insertDocuments([letter]);
    assert.deepEqual([next.insertedCount, next.documents[0].asn, next.restored], [1, asn + 1, []]);

    // Guesses are stored, found, and kept until someone confirms them.
    const unsure = { ...docs[0], asn: 0, sha256: 'e'.repeat(64), storagePath: '', guessed: ['sender', 'date'] as GuessedField[] };
    const unsureAsn = (await repo.insertDocuments([unsure])).documents[0].asn;
    assert.deepEqual((await repo.getDocumentByAsn(asn + 1))?.guessed, []);
    assert.deepEqual((await repo.updateDocumentMetadata(unsureAsn, { docType: 'LETTER' }))?.guessed, ['sender', 'date']);
    assert.deepEqual((await repo.searchDocuments('', { onlyGuessed: true })).documents.map((d) => d.asn), [unsureAsn]);
    assert.deepEqual((await repo.updateDocumentMetadata(unsureAsn, { guessed: ['date'] }))?.guessed, ['date']);
    assert.deepEqual((await repo.updateDocumentMetadata(unsureAsn, { guessed: [] }))?.guessed, []);
    assert.deepEqual((await repo.searchDocuments('', { onlyGuessed: true })).documents, []);

    await repo.recordAudit({
        actorType: 'worker',
        action: 'repository_test',
        entityType: 'workspace',
        metadata: { ok: true },
    });
    await Promise.all([1, 2, 3].map((n) => repo.recordAudit({ actorType: 'user', action: 'repository_test', entityType: 'workspace', metadata: { n, name: 'Zürich' } })));
    const audit = await repo.listAuditEntries();
    assert.deepEqual(audit.map((e) => e.entryNo), [1, 2, 3, 4]);
    assert.equal(audit[0].details, '{"ok":true}');
    assert.deepEqual(checkAuditLog(audit), []);
}

test('SqliteVaultRepository persists statements, deduplicated documents, links, decisions, and audit logs', async () => {
    const repo = createVaultRepository({ databaseUrl: '', sqlitePath: ':memory:' });
    try {
        await runRepositoryContractSuite(repo);
    } finally {
        await repo.close();
    }
});

if (process.env.DATABASE_URL?.startsWith('postgres')) {
    test('PostgresVaultRepository passes persistence contract against live PostgreSQL', async () => {
        const repo = createVaultRepository({ databaseUrl: process.env.DATABASE_URL });
        try {
            await runRepositoryContractSuite(repo);
        } finally {
            await repo.close();
        }
    });
}
