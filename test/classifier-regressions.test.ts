import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { PostgresVaultRepository } from '../src/db/postgres-repository.ts';
import {
    CATEGORY_RULES,
    KNOWN_SENDERS,
    renderClassRulesCopybook,
    TAG_RULES,
    toCorpus,
    toCorpusWords,
} from '../src/dms/classification-rules.ts';
import { buildDocClassifyInput, classifyAndExtractDocument } from '../src/dms/classifier.ts';
import { extractTextFromFile, looksReadable } from '../src/dms/extractor.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const TODAY = new Date().toISOString().slice(0, 10);

function classify(text: string, filename = 'scan.txt') {
    return classifyAndExtractDocument({ filename, text, rawBytes: Buffer.from(text, 'utf8') });
}

function pdf(stream: string, dictionary = '/Filter /FlateDecode'): Buffer {
    const raw = Buffer.from(stream, 'latin1');
    const body = dictionary.includes('FlateDecode') ? deflateSync(raw) : raw;
    return Buffer.concat([
        Buffer.from(`%PDF-1.4\n4 0 obj\n<< /Length ${body.length} ${dictionary} >>\nstream\n`, 'latin1'),
        body,
        Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
}

test('reads amounts in every common Swiss and foreign notation', () => {
    const cases: Array<[string, bigint, string]> = [
        ['Rechnung CHF 1,234.50', 123450n, 'CHF'],
        ["Rechnung CHF 1'234.50", 123450n, 'CHF'],
        ['Rechnung CHF 1’234.50', 123450n, 'CHF'],
        ['Rechnung CHF 1 234.50', 123450n, 'CHF'],
        ['Rechnung EUR 1.234,50', 123450n, 'EUR'],
        ["Rechnung 1'234.50 CHF", 123450n, 'CHF'],
        ['Rechnung Fr. 420.-', 42000n, 'CHF'],
        ["Rechnung CHF 1'234'567.00", 123456700n, 'CHF'],
        ['Rechnung ohne Betrag', 0n, 'CHF'],
    ];
    for (const [text, amount, currency] of cases) {
        const res = classify(text);
        assert.equal(res.amountMinor, amount, text);
        assert.equal(res.currency, currency, text);
    }
});

test('takes the invoice total rather than the first or a partial amount', () => {
    const cases: Array<[string, bigint]> = [
        ['Rechnung\nPosten A CHF 10.00\nMwSt CHF 0.81\nTotal CHF 10.81', 1081n],
        ['Rechnung\nZwischentotal CHF 100.00\nMwSt 8.1% CHF 8.10\nRechnungsbetrag CHF 108.10', 10810n],
        ['Rechnung CHF\nTotal exkl. MwSt 100.00\nTotal inkl. 8.1% MwSt 108.10', 10810n],
        ['Rechnung\nA CHF 10.00\nTotal CHF\n10.81\nVersicherungssumme CHF 5000.00', 1081n],
        ['Rechnung\nA CHF 10.00\nB CHF 25.00', 2500n],
        ['Rechnung CHF 80.00\nTotal bis 31.03.2027', 8000n],
    ];
    for (const [text, amount] of cases) {
        assert.equal(classify(text).amountMinor, amount, text);
    }
});

test('finds dates next to underscores and rejects impossible ones', () => {
    assert.equal(classify('', 'UBS_Kontoauszug_2026-03-31.pdf').date, '2026-03-31');
    assert.equal(classify('', 'Rechnung_2026-03.pdf').date, '2026-03-01');
    assert.equal(classify('Zürich, 5. März 2026').date, '2026-03-05');
    assert.equal(classify('Datum 45.13.2026').date, TODAY);
    assert.equal(classify('Datum 31.02.2026').date, TODAY);
    assert.equal(classify('Nr 2026-13-45, Datum 15.11.2026').date, '2026-11-15');
});

test('names the issuer, not the bank in the payment details', () => {
    assert.equal(
        classify('Muster Sanitaer AG\nRechnung 12\nTotal CHF 500.00\nBankverbindung: UBS Switzerland AG').correspondent,
        'Muster Sanitaer AG',
    );
    assert.equal(classify('Hans Muster\nRechnung\nBankverbindung:\nUBS Switzerland AG', 'muster.txt').correspondent, 'Muster');
    assert.equal(classify('UBS Switzerland AG\nKontoauszug').correspondent, 'UBS Switzerland AG');
    assert.equal(classify('', 'UBS_Kontoauszug.pdf').correspondent, 'UBS Switzerland AG');
    assert.equal(classify('Migros Bank AG\nKontoauszug').correspondent, 'Migros Bank AG');
    assert.equal(classify('Migros\nKassenbon\nTotal CHF 12.00').correspondent, 'Migros Genossenschaft');
    assert.equal(classify('Correspondent: Anna Beispiel\nUBS').correspondent, 'Anna Beispiel');
});

test('matches short keywords as whole words only', () => {
    assert.equal(classify('Guten Tag, dies ist ein privater Brief.').docType, 'LETTER');
    assert.equal(classify('Das Tagblatt berichtet. Wir stehen gerne zur Verfügung.').docType, 'LETTER');
    const goods = classify('Muster AG\nBetrifft: Lieferung des Kunststoffs');
    assert.equal(goods.correspondent, 'Muster AG');
    assert.equal(goods.docType, 'LETTER');
    assert.equal(classify('Swisscom\nMobilfunk Rechnung\nRechnungsnummer 5, Rechnung vom Mai, MWST 8.1%').docType, 'UTILITIES');
});

test('treats umlauts and their ASCII spellings alike', () => {
    for (const text of ['Kündigung per Ende Monat', 'Kuendigung per Ende Monat', 'Ku\u0308ndigung per Ende Monat']) {
        const res = classify(text);
        assert.equal(res.docType, 'CONTRACT', text);
        assert.ok(res.tags.includes('cancellation'), text);
    }
});

test('COBOL copybook matches the TypeScript rules', () => {
    const copybook = readFileSync('services/cobol-ledger/copybooks/CLASSRULES.cpy', 'utf8').replaceAll('\r\n', '\n');
    assert.equal(copybook, renderClassRulesCopybook(), 'Run: npm run gen:cobol-rules');
    const keywords = [...CATEGORY_RULES.flatMap((r) => r.groups.flatMap((g) => g.keywords)), ...TAG_RULES.flatMap((t) => t.keywords), ...KNOWN_SENDERS.flatMap((s) => s.keywords)];
    for (const k of keywords) {
        assert.match(k, /^_?[A-Z0-9]+(?:_[A-Z0-9]+)*_?$/, `${k} can never match a normalized corpus`);
    }
});

test('COBOL input lines fit the 256-byte buffer and keep every word', () => {
    const words = toCorpusWords(`${'Prämienrechnung '.repeat(500)}${'x'.repeat(900)}`);
    const lines = buildDocClassifyInput('SCAN', words, '2026-01-01', null, 'TAX').trimEnd().split('\n');
    assert.ok(lines.every((l) => /^[\x20-\x7e]{1,256}$/.test(l)));
    assert.deepEqual(lines.slice(0, 3), ['DATE|2026-01-01', 'FILENAME|SCAN', 'HINT|TAX']);
    assert.equal(toCorpus(lines.slice(3).join(' ').split(' ')), toCorpus(words));
});

const cobolBin = process.env.COBOL_BIN_DIR ? join(process.env.COBOL_BIN_DIR, 'doc_classify') : '';
test('COBOL and TypeScript engines agree', { skip: !existsSync(cobolBin) && 'doc_classify is not compiled' }, () => {
    const texts = [
        ...CATEGORY_RULES.flatMap((r) => r.groups.flatMap((g) => g.keywords.map((k) => k.replaceAll('_', ' ')))),
        ...TAG_RULES.flatMap((t) => t.keywords.map((k) => k.replaceAll('_', ' '))),
        'Swisscom Mobilfunk Rechnung Rechnungsnummer 5 Rechnung MWST',
        'Substanz am Schwarztor, privater Brief über Kunststoffs',
        'Einwohnerkontrolle: Spende, Frist, Kündigung, 21 00000 00003 13947 14300 09017',
        'Wort '.repeat(9000) + 'Steueramt',
        'Guten Tag',
    ];
    const dir = process.env.COBOL_BIN_DIR;
    for (const text of texts) {
        const viaCobol = classify(text);
        assert.equal(viaCobol.engine, 'gnucobol');
        try {
            delete process.env.COBOL_BIN_DIR;
            assert.deepEqual({ ...viaCobol, engine: '' }, { ...classify(text), engine: '' }, text.slice(0, 80));
        } finally {
            process.env.COBOL_BIN_DIR = dir;
        }
    }
});

test('reads PDF strings with nested brackets and kerning gaps', async () => {
    const text = await extractTextFromFile(pdf('BT [(Rech)-20(nung)-300(Mai \\(2026\\))] TJ (Total (inkl.) 5]) Tj ET'), 'a.pdf');
    assert.equal(text, 'Rechnung Mai (2026)\nTotal (inkl.) 5]');
});

test('does not accept glyph codes as readable PDF text', async () => {
    assert.equal(looksReadable('\u0000&\u0000\'\u0000(\u0000)'), false);
    assert.equal(looksReadable('!"#$ %&\'( )*+,'), false);
    assert.equal(looksReadable("Prämienrechnung CHF 1'234.50"), true);
    const text = await extractTextFromFile(pdf('BT <00260027002800290030> Tj ET'), 'a.pdf');
    assert.ok(text === '' || looksReadable(text));
});

test('hostile PDFs are handled quickly and within the memory limit', async () => {
    const inputs = [
        pdf('['.repeat(4_000_000)),
        pdf('<'.repeat(4_000_000)),
        pdf('('.repeat(4_000_000)),
        pdf(`BT (Rechnung) Tj ET${' '.repeat(100_000_000)}`),
        Buffer.from('stream\nx endstream '.repeat(200_000), 'latin1'),
    ];
    for (const input of inputs) {
        const started = performance.now();
        assert.equal(await extractTextFromFile(input, 'a.pdf'), '');
        // The old regex scanner was quadratic on the first input; the
        // allowance covers pdftotext and pdftoppm start-up on slow machines.
        assert.ok(performance.now() - started < 10_000);
    }
});

test('PostgreSQL reads real tags for single documents and duplicates', async () => {
    let tags = ['2026', 'tax'];
    const row = {
        id: 'd1', asn: 1, file_sha256: 'a', due_date: '2026-01-01', doc_type_name: 'TAX', correspondent_name: 'Steueramt',
        title: 'Steueramt', ocr_text: 'Steueramt Zuerich, Frist 31.03.2027', qr_amount_minor: '0', qr_currency: 'CHF',
        qr_reference: null, qr_iban: null, archive_pdfa_path: 'x', original_path: 'y', max_asn: 1,
    };
    const pool = {
        async query(sql: string, params: string[] = []) {
            if (sql.includes('DELETE FROM document_tags')) tags = [];
            if (sql.includes('INSERT INTO tags')) tags.push(params[1]);
            return { rows: [sql.includes('AS tags_csv') ? { ...row, tags_csv: tags.join(',') } : row] };
        },
    };
    const repo = new PostgresVaultRepository('postgres://unused');
    Object.assign(repo, { pool, workspaceId: 'w' });

    const doc = await repo.getDocumentByAsn(1);
    assert.deepEqual(doc?.tags, ['2026', 'tax']);
    assert.ok(doc);
    assert.deepEqual((await repo.insertDocuments([doc])).documents[0].tags, ['2026', 'tax']);
    // The PATCH handler writes the tags it read back when only the category changes.
    const updated = await repo.updateDocumentMetadata(1, { docType: 'GOVERNMENT', tags: doc.tags });
    assert.deepEqual(updated?.tags, ['2026', 'tax']);
});

test('uploads accept thousands separators and leave no file behind when rejected', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sg-upload-'));
    const vaultDir = join(tempDir, 'vault');
    const server = createSinghGlobalServer({ sqlitePath: join(tempDir, 'test.sqlite'), vaultDir });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
        const { port } = server.address() as AddressInfo;
        const upload = (filename: string, text: string, extra: object = {}) =>
            fetch(`http://127.0.0.1:${port}/api/upload/document`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ filename, contentBase64: Buffer.from(text).toString('base64'), ...extra }),
            });
        const stored = (name: string) => readdirSync(join(vaultDir, 'originals')).some((f) => f.endsWith(name));

        const ok = await upload('good.txt', 'Rechnung CHF 1,234.50');
        assert.equal(ok.status, 201);
        assert.equal(((await ok.json()) as { document: { amountFormatted: string } }).document.amountFormatted, '1234.50');
        assert.equal(stored('good.txt'), true);

        assert.equal((await upload('baddate.txt', 'Rechnung', { date: '2026-13-45' })).status, 400);
        assert.equal(stored('baddate.txt'), false);
        assert.equal((await upload('badamount.txt', 'Rechnung 2', { amount: 'abc' })).status, 400);
        assert.equal(stored('badamount.txt'), false);
    } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
        rmSync(tempDir, { recursive: true, force: true });
    }
});
