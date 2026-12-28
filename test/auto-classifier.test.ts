import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { classifyAndExtractDocument } from '../src/dms/classifier.ts';
import { extractTextFromFile } from '../src/dms/extractor.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

function buildMinimalFlatePdf(lines: string[]): Buffer {
    const escaped = lines.map((l) => `(${l.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')}) Tj`).join('\n');
    const streamBody = `BT\n/F1 12 Tf\n72 720 Td\n${escaped}\nET\n`;
    const compressed = deflateSync(Buffer.from(streamBody, 'latin1'));
    const header = Buffer.from(
        `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n4 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`,
        'latin1',
    );
    const footer = Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1');
    return Buffer.concat([header, compressed, footer]);
}

test('extracts compressed FlateDecode PDF tax letter and auto-classifies with tags', async () => {
    const pdf = buildMinimalFlatePdf([
        'Steueramt der Stadt Zuerich',
        'Datum: 15.11.2026',
        'Steuererklaerung 2026 - Aufforderung zur Einreichung',
        'Bitte einreichen - Frist 31.03.2027',
    ]);

    const extracted = await extractTextFromFile(pdf, 'brief-001.pdf');
    assert.match(extracted, /Steueramt/);
    assert.match(extracted, /Steuererklaerung 2026/);

    const classified = classifyAndExtractDocument({
        filename: 'brief-001.pdf',
        text: extracted,
        rawBytes: pdf,
    });
    assert.equal(classified.docType, 'TAX');
    assert.equal(classified.correspondent, 'Steueramt');
    assert.equal(classified.date, '2026-11-15');
    assert.ok(classified.tags.includes('2026'));
    assert.ok(classified.tags.includes('tax'));
    assert.ok(classified.tags.includes('action-required'));
});

test('classifies Swiss letters across housing, insurance, utilities, employment, government, contract, and general letter', () => {
    const cases: Array<[string, string, string]> = [
        ['doc1.txt', 'Wincasa AG\nNebenkostenabrechnung 2026 Mietwohnung CHF 420.00', 'HOUSING'],
        ['doc2.txt', 'Helsana Versicherungen AG\nPraemienrechnung Krankenkasse CHF 412.60', 'INSURANCE'],
        ['doc3.txt', 'Swisscom (Schweiz) AG\nInternetabo und Mobilfunk Rechnung CHF 89.00', 'UTILITIES'],
        ['doc4.txt', 'Lohnabrechnung November 2026\nArbeitgeber Helvetia Tech AG', 'EMPLOYMENT'],
        ['doc5.txt', 'Strassenverkehrsamt Kanton Zuerich\nAmtliche Vorladung', 'GOVERNMENT'],
        ['doc6.txt', 'Kuendigung Vertrag per 31.03.2027\nVertragsnummer 8841', 'CONTRACT'],
        ['doc7.txt', 'Guten Tag\nVielen Dank fuer Ihren Besuch gestern.', 'LETTER'],
    ];

    for (const [filename, text, expectedType] of cases) {
        const res = classifyAndExtractDocument({
            filename,
            text,
            rawBytes: Buffer.from(text, 'utf8'),
        });
        assert.equal(res.docType, expectedType, `Expected ${expectedType} for ${filename}, got ${res.docType}`);
    }
});

test('zero-metadata PDF upload auto-sorts into archive folder, filters by category, and allows manual reclassification', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sg-autosort-'));
    const vaultDir = join(tempDir, 'vault');
    const server = createSinghGlobalServer({
        sqlitePath: join(tempDir, 'test.sqlite'),
        vaultDir,
    });
    await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
    });

    try {
        const { port } = server.address() as AddressInfo;
        const base = `http://127.0.0.1:${port}`;

        const pdf = buildMinimalFlatePdf([
            'Steueramt Kanton Zuerich',
            'Datum: 20.11.2026',
            'Steuererklaerung 2026',
            'Frist: 31.03.2027',
        ]);

        const uploadRes = await fetch(`${base}/api/upload/document`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                filename: 'scan-9941.pdf',
                contentBase64: pdf.toString('base64'),
            }),
        });
        assert.equal(uploadRes.status, 201);
        const uploaded = (await uploadRes.json()) as {
            document: { asn: number; docType: string; correspondent: string; storagePath: string };
            autoSorted: { category: string; archivePath: string };
        };

        assert.equal(uploaded.document.docType, 'TAX');
        assert.equal(uploaded.document.correspondent, 'Steueramt');
        assert.match(uploaded.document.storagePath, /^2026\/TAX\/2026-11-20_Steueramt_ASN000004\.pdf$/);
        assert.equal(existsSync(join(vaultDir, 'archive', uploaded.document.storagePath)), true);

        const filterRes = await fetch(`${base}/api/dms/search?category=TAX&sort=newest`);
        assert.equal(filterRes.status, 200);
        const filterJson = (await filterRes.json()) as {
            documents: Array<{ asn: number; docType: string }>;
            categoryCounts: Record<string, number>;
        };
        assert.equal(filterJson.documents.length, 1);
        assert.equal(filterJson.documents[0].asn, 4);
        assert.equal(filterJson.categoryCounts.TAX, 1);

        const patchRes = await fetch(`${base}/api/documents/4`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ docType: 'GOVERNMENT', tags: ['2026', 'official'] }),
        });
        assert.equal(patchRes.status, 200);
        const patched = (await patchRes.json()) as { document: { docType: string; storagePath: string; tags: string[] } };
        assert.equal(patched.document.docType, 'GOVERNMENT');
        assert.match(patched.document.storagePath, /^2026\/GOVERNMENT\/2026-11-20_Steueramt_ASN000004\.pdf$/);
        assert.equal(existsSync(join(vaultDir, 'archive', patched.document.storagePath)), true);
        assert.deepEqual(patched.document.tags, ['2026', 'official']);
    } finally {
        await new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
        });
        rmSync(tempDir, { recursive: true, force: true });
    }
});
