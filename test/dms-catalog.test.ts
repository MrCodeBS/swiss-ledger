import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ingestAllBankFolders } from '../src/connectors/camt053-folder.ts';
import { parseSwissQrBillPayload } from '../src/dms/qr-bill-parser.ts';
import {
    DOCREC_RECORD_LENGTH,
    formatDocRecords,
    ingestDmsWithCobol,
    matchDmsTransactionsWithCobol,
    scanInboxDocuments,
    searchDmsWithCobol,
} from '../src/dms/vault.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

test('parses Swiss QR-Bill SPC 0200 payloads with IBAN Mod-97 and QRR Mod-10 validation', () => {
    const ewz = parseSwissQrBillPayload(readFileSync('fixtures/dms-inbox/ewz-2026-11-qrbill.spc', 'utf8'));
    assert.equal(ewz.iban, 'CH4431999123000889012');
    assert.equal(ewz.ibanValid, true);
    assert.equal(ewz.amountMinor, 34280n);
    assert.equal(ewz.currency, 'CHF');
    assert.equal(ewz.referenceType, 'QRR');
    assert.equal(ewz.reference, '210000000003139471430009017');
    assert.equal(ewz.referenceValid, true);
    assert.equal(ewz.debtorName, 'Singh Global');

    const helsana = parseSwissQrBillPayload(readFileSync('fixtures/dms-inbox/helsana-2026-11-qrbill.spc', 'utf8'));
    assert.equal(helsana.amountMinor, 41260n);
    assert.equal(helsana.reference, '310000000000000000001234566');
    assert.equal(helsana.referenceValid, true);
});

test('formats DMS inbox records into exact 320-byte DOCREC.cpy lines matching sample_docs_in.dat', () => {
    const docs = scanInboxDocuments('fixtures/dms-inbox');
    assert.equal(docs.length, 3);

    const formatted = formatDocRecords(docs);
    const lines = formatted.replace(/\r?\n$/, '').split('\n');
    assert.equal(lines.length, 3);
    for (const line of lines) {
        assert.equal(Buffer.byteLength(line, 'utf8'), DOCREC_RECORD_LENGTH);
    }

    const expected = readFileSync('services/cobol-ledger/test/sample_docs_in.dat', 'utf8').replaceAll('\r\n', '\n');
    assert.equal(formatted, expected);
});

test('DMS ingest assigns sequential ASNs, skips SHA-256 duplicates, searches, and matches CAMT.053', async () => {
    const incoming = scanInboxDocuments('fixtures/dms-inbox');
    const first = ingestDmsWithCobol(incoming);
    assert.equal(first.brand, 'SINGH GLOBAL');
    assert.equal(first.ingestedCount, 3);
    assert.equal(first.duplicatesSkipped, 0);
    assert.equal(first.lastAsn, 3);
    assert.deepEqual(
        first.catalog.map((d) => d.asn),
        [1, 2, 3],
    );
    assert.match(first.catalog[0].storagePath, /^2026\/RECEIPT\/20261109_ASN000001\.pdf$/);

    const repeat = ingestDmsWithCobol(incoming, first.catalog);
    assert.equal(repeat.ingestedCount, 0);
    assert.equal(repeat.duplicatesSkipped, 3);

    const ewzSearch = searchDmsWithCobol(first.catalog, 'EWZ');
    assert.equal(ewzSearch.matches.length, 1);
    assert.equal(ewzSearch.totalMinor, 34280n);
    assert.equal(searchDmsWithCobol(first.catalog, 'Elektrizität').matches.length, 1);

    const statements = await ingestAllBankFolders('fixtures/bank-imports');
    const match = matchDmsTransactionsWithCobol(first.catalog, statements);
    assert.equal(match.links.length, 3);
    assert.equal(match.unmatchedDocs.length, 0);

    const byCorrespondent = new Map(match.links.map((l) => [l.document.correspondent, l]));
    assert.equal(byCorrespondent.get('EWZ Elektrizitätswerk')?.strategy, 'EXACT_QRR');
    assert.equal(byCorrespondent.get('Helsana Versicherungen AG')?.strategy, 'EXACT_QRR');
    assert.equal(byCorrespondent.get('Coop Genossenschaft')?.strategy, 'AMOUNT_DATE');
});

test('Singh Global web server serves branded HTML, PNG logo, overview JSON, and DMS search', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sg-web-'));
    const server = createSinghGlobalServer({
        sqlitePath: join(tempDir, 'test.sqlite'),
        vaultDir: join(tempDir, 'vault'),
    });
    await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
    });

    try {
        const { port } = server.address() as AddressInfo;
        const base = `http://127.0.0.1:${port}`;

        const healthRes = await fetch(`${base}/health`);
        assert.equal(healthRes.status, 200);
        const health = (await healthRes.json()) as { status: string; brand: string };
        assert.equal(health.status, 'ok');
        assert.equal(health.brand, 'SINGH GLOBAL');

        const htmlRes = await fetch(`${base}/`);
        assert.equal(htmlRes.status, 200);
        const html = await htmlRes.text();
        assert.match(html, /SINGH GLOBAL/);
        assert.match(html, /data-theme="swiss"/);
        assert.match(html, /meta name="color-scheme"/);
        assert.match(html, /role="tablist"/);
        assert.match(html, /id="upload-dialog"/);
        for (const forbidden of ['Paperless', 'live-dot', 'ts-fallback', 'DOCREC', 'INVREC', 'COMP-3', 'TABULAR-NUMS']) {
            assert.equal(html.includes(forbidden), false, `Unexpected slop token in HTML: ${forbidden}`);
        }

        const cssRes = await fetch(`${base}/styles.css`);
        assert.equal(cssRes.status, 200);
        const css = await cssRes.text();
        assert.match(css, /#ffffff/);
        assert.match(css, /#e60000/);
        assert.match(css, /tabular-nums lining-nums/);
        assert.match(css, /container-type: inline-size/);
        assert.match(css, /@container \(width < 560px\)/);
        assert.match(css, /data-theme="swiss-dark"/);
        assert.match(css, /data-theme="blue"/);
        assert.match(css, /data-theme="classic"/);

        const logoRes = await fetch(`${base}/assets/singh-global-logo.png`);
        assert.equal(logoRes.status, 200);
        assert.equal(logoRes.headers.get('content-type'), 'image/png');
        const logoBytes = await logoRes.arrayBuffer();
        assert.ok(logoBytes.byteLength > 1000);

        const overviewRes = await fetch(`${base}/api/overview`);
        assert.equal(overviewRes.status, 200);
        const overview = (await overviewRes.json()) as {
            brand: string;
            accounts: unknown[];
            dms: { documents: unknown[] };
            matches: unknown[];
            triage: Array<{ invoiceId: string; decision: string }>;
        };
        assert.equal(overview.brand, 'SINGH GLOBAL');
        assert.equal(overview.accounts.length, 3);
        assert.equal(overview.dms.documents.length, 3);
        assert.equal(overview.matches.length, 3);
        assert.equal(overview.triage.length, 3);

        const searchRes = await fetch(`${base}/api/dms/search?q=EWZ`);
        assert.equal(searchRes.status, 200);
        const searchJson = (await searchRes.json()) as {
            documents: Array<{ correspondent: string }>;
            totalFormatted: string;
        };
        assert.equal(searchJson.documents.length, 1);
        assert.equal(searchJson.documents[0].correspondent, 'EWZ Elektrizitätswerk');
        assert.equal(searchJson.totalFormatted, '342.80');

        const uploadDocPayload = {
            filename: 'migros-receipt.txt',
            contentBase64: Buffer.from('Migros Zürich CHF 24.50', 'utf8').toString('base64'),
            docType: 'RECEIPT',
            correspondent: 'Migros Zürich',
            date: '2026-11-18',
            currency: 'CHF',
            amount: '24.50',
            tags: 'groceries',
        };
        const upDocRes = await fetch(`${base}/api/upload/document`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(uploadDocPayload),
        });
        assert.equal(upDocRes.status, 201);
        const upDocJson = (await upDocRes.json()) as { duplicate: boolean; document: { asn: number } };
        assert.equal(upDocJson.duplicate, false);
        assert.equal(upDocJson.document.asn, 4);

        const dupDocRes = await fetch(`${base}/api/upload/document`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(uploadDocPayload),
        });
        assert.equal(dupDocRes.status, 200);
        const dupDocJson = (await dupDocRes.json()) as { duplicate: boolean; document: { asn: number } };
        assert.equal(dupDocJson.duplicate, true);
        assert.equal(dupDocJson.document.asn, 4);

        const fileRes = await fetch(`${base}/api/documents/4/file`);
        assert.equal(fileRes.status, 200);
        assert.equal(await fileRes.text(), 'Migros Zürich CHF 24.50');

        const extraXml = `<?xml version="1.0" encoding="UTF-8"?>
        <Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
          <BkToCstmrStmt><Stmt>
            <Id>RAI-202611-01</Id>
            <Acct><Id><IBAN>CH1180808001234567890</IBAN></Id><Ccy>CHF</Ccy></Acct>
            <Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">500.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-11-01</Dt></Dt></Bal>
            <Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">475.50</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-11-30</Dt></Dt></Bal>
            <Ntry><Amt Ccy="CHF">24.50</Amt><CdtDbtInd>DBIT</CdtDbtInd><BookgDt><Dt>2026-11-18</Dt></BookgDt><AcctSvcrRef>RAI-REF-01</AcctSvcrRef></Ntry>
          </Stmt></BkToCstmrStmt>
        </Document>`;
        const upStmtRes = await fetch(`${base}/api/upload/statement`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ bankId: 'raiffeisen', filename: 'rai.xml', xml: extraXml }),
        });
        assert.equal(upStmtRes.status, 201);
        const upStmtJson = (await upStmtRes.json()) as { bankId: string; balanced: boolean };
        assert.equal(upStmtJson.bankId, 'raiffeisen');
        assert.equal(upStmtJson.balanced, true);

        const triageOverrideRes = await fetch(`${base}/api/triage/INV-002`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: 'PAY' }),
        });
        assert.equal(triageOverrideRes.status, 200);

        const afterOverviewRes = await fetch(`${base}/api/overview`);
        const afterOverview = (await afterOverviewRes.json()) as {
            accounts: unknown[];
            dms: { documents: unknown[] };
            matches: unknown[];
            triage: Array<{ invoiceId: string; decision: string }>;
        };
        assert.equal(afterOverview.accounts.length, 4);
        assert.equal(afterOverview.dms.documents.length, 4);
        assert.equal(afterOverview.matches.length, 4);
        assert.equal(afterOverview.triage.find((t) => t.invoiceId === 'INV-002')?.decision, 'PAY');
    } finally {
        await new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
        });
        rmSync(tempDir, { recursive: true, force: true });
    }
});
