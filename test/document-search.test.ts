import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { findSnippet, foldForSearch, parseSearchTerms } from '../src/db/document-search.ts';
import { SqliteVaultRepository } from '../src/db/sqlite-repository.ts';
import { extractTextFromFile, type RunTool } from '../src/dms/extractor.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const hasTool = (name: string, arg: string) => spawnSync(name, [arg]).error === undefined;
const canRecognise = hasTool('tesseract', '--version') && hasTool('pdftoppm', '-v');

test('search ignores accents, apostrophes and the order of words', () => {
    assert.equal(foldForSearch('ZÜRICH'), foldForSearch('Zuerich'));
    assert.equal(foldForSearch('Zürich'), foldForSearch('zurich'));
    assert.equal(foldForSearch("CHF 1'234.50"), foldForSearch('chf 1234.50'));
    assert.equal(foldForSearch('Straße Müller'), 'strasse muller');
    assert.deepEqual(parseSearchTerms(' Müller  "Zürich West" müller '), ['muller', 'zurich west']);
    assert.deepEqual(parseSearchTerms('*'), []);
    assert.deepEqual(parseSearchTerms(''), []);
});

test('the snippet is the matching part of a line', () => {
    assert.equal(findSnippet('Erste Zeile\n  Miete   Zürich \nMiete', ['zurich']), 'Miete Zürich');
    assert.equal(findSnippet('Erste Zeile', ['zurich']), null);
    const long = findSnippet(`${'wort '.repeat(100)}Kündigungsfrist${' wort'.repeat(100)}`, ['kundigungsfrist']);
    assert.match(long ?? '', /^….*Kündigungsfrist.*…$/);
    assert.ok((long ?? '').length <= 162);
});

/** Stands in for pdftotext, pdftoppm and tesseract. */
function fakeTools(pages: string[]): { run: RunTool; recognised: string[] } {
    const recognised: string[] = [];
    const run: RunTool = async (command, args) => {
        if (command === 'pdftotext') return pages.map((p) => `${p}\f`).join('');
        if (command === 'pdftoppm') {
            // Saving as PNG takes 16 seconds a page on a Raspberry Pi, this takes one.
            assert.ok(!args.includes('-png'));
            writeFileSync(`${args.at(-1)}.pgm`, `page ${args[1]}`);
            return '';
        }
        const page = readFileSync(args[0], 'utf8');
        recognised.push(page);
        return `Text from ${page}\n`;
    };
    return { run, recognised };
}

test('only the scanned pages of a PDF go through text recognition, in order', async () => {
    const { run, recognised } = fakeTools(['', 'A page with plenty of real text on it', ' 3 ']);
    const text = await extractTextFromFile(Buffer.from('%PDF'), 'mixed.pdf', run);
    assert.deepEqual(recognised, ['page 1', 'page 3']);
    assert.equal(text, 'Text from page 1\nA page with plenty of real text on it\nText from page 3');

    const long = fakeTools(Array(30).fill(''));
    await extractTextFromFile(Buffer.from('%PDF'), 'long.pdf', long.run);
    assert.equal(long.recognised.length, 10);
});

test('a page that was only half saved is left out', async () => {
    const { run, recognised } = fakeTools(['', '', '']);
    const text = await extractTextFromFile(Buffer.from('%PDF'), 'slow.pdf', async (command, args, timeout) => {
        const output = await run(command, args, timeout);
        return command === 'pdftoppm' && args[1] === '2' ? null : output;
    });
    assert.deepEqual(recognised, ['page 1', 'page 3']);
    assert.equal(text, 'Text from page 1\nText from page 3');
});

test('text recognition runs once at a time', async () => {
    let running = 0;
    let most = 0;
    const run: RunTool = async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 10));
        running -= 1;
        return 'text';
    };
    const results = await Promise.all(['a.png', 'b.jpg', 'c.png'].map((name) => extractTextFromFile(Buffer.from('x'), name, run)));
    assert.deepEqual([results, most], [['text', 'text', 'text'], 1]);
});

function buildPdf(objects: Buffer[]): Buffer {
    const body = objects.map((o, i) => Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from('\nendobj\n')]));
    return Buffer.concat([Buffer.from('%PDF-1.4\n'), ...body, Buffer.from('trailer << /Root 1 0 R >>\n%%EOF')]);
}

function pdfPage(resources: string, content: string, extra: Buffer): Buffer {
    return buildPdf([
        Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
        Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
        Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << ${resources} >> /Contents 4 0 R >>`),
        Buffer.from(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`),
        extra,
    ]);
}

test('reads a page that was scanned sideways', { skip: !canRecognise && 'tesseract is not installed' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocr-'));
    try {
        const lines = [
            'Hausverwaltung Muster in Winterthur', 'Sehr geehrte Damen und Herren', 'Wir haben Ihre Nachricht erhalten und danken Ihnen',
            'Die Heizung wird am Montag repariert', 'Bitte lassen Sie den Keller an diesem Tag offen', 'Freundliche Grüsse aus der Verwaltung',
        ];
        const content = `BT /F1 20 Tf 40 760 Td 30 TL ${lines.map((l) => `(${l.replace('ü', '\\374')}) Tj T*`).join(' ')} ET`;
        const font = Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
        writeFileSync(join(dir, 'a.pdf'), pdfPage('/Font << /F1 5 0 R >>', content, font));
        spawnSync('pdftoppm', ['-r', '200', '-gray', '-singlefile', join(dir, 'a.pdf'), join(dir, 'a')]);

        const pgm = readFileSync(join(dir, 'a.pgm'));
        const header = /^P5\s+(\d+)\s+(\d+)\s+255\s/.exec(pgm.toString('latin1', 0, 40));
        assert.ok(header);
        const [w, h] = [Number(header[1]), Number(header[2])];
        const pixels = pgm.subarray(header[0].length);
        const turned = Buffer.alloc(w * h);
        for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) turned[x * h + (h - 1 - y)] = pixels[y * w + x];

        const data = deflateSync(turned);
        const image = Buffer.concat([
            Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${h} /Height ${w} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${data.length} >>\nstream\n`),
            data,
            Buffer.from('\nendstream'),
        ]);
        const scan = pdfPage('/XObject << /Im1 5 0 R >>', 'q 595 0 0 421 0 200 cm /Im1 Do Q', image);
        const text = await extractTextFromFile(scan, 'scan.pdf');
        assert.match(text, /Winterthur/);
        assert.match(text, /Heizung wird am Montag/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('finds text deep inside a document, and older documents after an update', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'search-'));
    const start = async () => {
        const repo = new SqliteVaultRepository(join(dir, 'x.sqlite'));
        const server = createSinghGlobalServer({ repo, vaultDir: join(dir, 'vault'), importsDir: join(dir, 'none'), inboxDir: join(dir, 'none') });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
        const send = async (method: string, path: string, body?: unknown) => {
            const res = await fetch(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
            return { status: res.status, data: await res.json() };
        };
        const stop = async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await repo.close();
        };
        return { repo, send, stop };
    };
    const search = (q: string) => `/dms/search?q=${encodeURIComponent(q)}`;
    let app = await start();
    try {
        const letter = `Hausverwaltung Muster AG\nDatum: 01.12.2026\n${'Zeile\n'.repeat(400)}Der Schlüssel liegt beim Hauswart.`;
        const upload = await app.send('POST', '/upload/document', { filename: 'brief.txt', contentBase64: Buffer.from(letter).toString('base64') });
        const { asn } = upload.data.document;

        const hit = (await app.send('GET', search('hauswart schlussel'))).data.documents;
        assert.deepEqual(hit.map((d: { snippet: string }) => d.snippet), ['Der Schlüssel liegt beim Hauswart.']);
        assert.equal((await app.send('GET', search('hauswart fehlt'))).data.documents.length, 0);
        assert.equal((await app.send('GET', `/documents/${asn}/text`)).data.text, letter);
        assert.equal((await app.send('GET', '/documents/999/text')).status, 404);

        const before = (await app.send('GET', search('*'))).data.documents.find((d: { asn: number }) => d.asn === asn);
        const edited = await app.send('PATCH', `/documents/${asn}`, { date: '2027-01-15', amount: '80.50', currency: 'EUR', tags: 'wohnung' });
        const { date, amountFormatted, currency, storagePath, tags } = edited.data.document;
        assert.deepEqual([date, amountFormatted, currency, tags], ['2027-01-15', '80.50', 'EUR', ['wohnung']]);
        assert.match(storagePath, /^2027\/.*2027-01-15_/);
        const { changes } = (await app.send('GET', '/audit')).data.entries[0].details;
        assert.deepEqual([changes.date, changes.amount], [
            [before.date, '2027-01-15'],
            [`${before.currency} ${before.amountFormatted}`, 'EUR 80.50'],
        ]);
        assert.equal((await app.send('PATCH', `/documents/${asn}`, { date: '2027-02-30' })).status, 400);
        assert.equal((await app.send('PATCH', `/documents/${asn}`, { amount: 'viel' })).status, 400);
        await app.stop();

        // The same database as an older version would have left it.
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(join(dir, 'x.sqlite'));
        db.exec('DROP TABLE document_texts');
        db.close();
        app = await start();
        let found = 0;
        for (let i = 0; i < 100 && found === 0; i += 1) {
            found = (await app.send('GET', search('hauswart'))).data.documents.length;
            if (found === 0) await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.equal(found, 1);
    } finally {
        await app.stop();
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
