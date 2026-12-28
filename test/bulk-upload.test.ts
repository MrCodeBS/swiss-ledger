import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bankFromIban } from '../src/domain/swiss-banks.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

async function withApp(run: (upload: (path: string, body: unknown) => Promise<Response>, base: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'bulk-'));
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault'), seedFixtures: false });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
        await run((path, body) => fetch(base + path, { method: 'POST', body: JSON.stringify(body) }), base);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

test('the bank is recognised from the account number', () => {
    assert.equal(bankFromIban('CH93 0070 0114 8000 0000 1'), 'zkb');
    assert.equal(bankFromIban('CH9300230114800000001'), 'ubs');
    assert.equal(bankFromIban('CH9309000000800000001'), 'postfinance');
    assert.equal(bankFromIban('CH9380808001234567890'), 'raiffeisen');
    assert.equal(bankFromIban('CH9306300001234567890'), 'valiant');
    assert.equal(bankFromIban('DE89370400440532013000'), null);
    assert.equal(bankFromIban(''), null);
});

test('a statement of an unknown bank asks for the bank instead of guessing', async () => {
    await withApp(async (upload) => {
        const [name] = readdirSync('fixtures/bank-imports/zkb');
        const xml = readFileSync(`fixtures/bank-imports/zkb/${name}`, 'utf8');
        const known = await upload('/api/upload/statement', { filename: name, xml: xml.replaceAll('CH9300762011623852957', 'CH5700700114800000001') });
        assert.deepEqual([known.status, ((await known.json()) as { bankId: string }).bankId], [201, 'zkb']);
        const unknown = await upload('/api/upload/statement', { filename: name, xml: xml.replaceAll('CH9300762011623852957', 'CH4431999123000889012') });
        assert.equal(unknown.status, 400);
        assert.match(((await unknown.json()) as { error: string }).error, /choose the bank/i);
    });
});

test('a 20 MB scan is accepted and a file over the limit gets a clear answer', async () => {
    await withApp(async (upload) => {
        const photo = (mb: number) => Buffer.alloc(mb * 1024 * 1024, 'x').toString('base64');
        assert.equal((await upload('/api/upload/document', { filename: 'scan.txt', contentBase64: photo(20) })).status, 201);
        const tooLarge = await upload('/api/upload/document', { filename: 'scan.txt', contentBase64: photo(30) });
        assert.equal(tooLarge.status, 413);
        assert.match(((await tooLarge.json()) as { error: string }).error, /25 MB/);
    });
});

test('a file sent as it is can have up to 100 MB', async () => {
    await withApp(async (_upload, base) => {
        const send = (body: Buffer, details: string) =>
            fetch(`${base}/api/upload/document`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Document': details }, body });
        const details = (fields: object) => encodeURIComponent(JSON.stringify(fields));

        const text = Buffer.concat([Buffer.from('Muster AG\n03.02.2026\n'), Buffer.alloc(60 * 1024 * 1024, 'x')]);
        const res = await send(text, details({ filename: 'Übersicht.txt', docType: 'LETTER', tags: 'büro' }));
        assert.equal(res.status, 201);
        const { document } = (await res.json()) as { document: { asn: number; docType: string; correspondent: string; tags: string[] } };
        assert.deepEqual([document.docType, document.correspondent, document.tags.includes('büro')], ['LETTER', 'Muster AG', true]);
        const stored = Buffer.from(await (await fetch(`${base}/api/documents/${document.asn}/file`)).arrayBuffer());
        assert.ok(stored.equals(text), 'every byte arrives');

        const tooLarge = await send(Buffer.alloc(101 * 1024 * 1024), details({ filename: 'a.pdf' }));
        assert.equal(tooLarge.status, 413);
        assert.match(((await tooLarge.json()) as { error: string }).error, /100 MB/);

        assert.equal((await send(Buffer.alloc(0), details({ filename: 'a.txt' }))).status, 400);
        for (const bad of ['%', 'null', '5', '%7B']) assert.equal((await send(Buffer.from('a'), bad)).status, 400, bad);
    });
});

test('many files at once each get their own number', async () => {
    await withApp(async (upload) => {
        const results = await Promise.all(
            Array.from({ length: 25 }, async (_, i) => {
                const contentBase64 = Buffer.from(`Quittung ${i}\nTotal CHF ${i + 1}.00\n`).toString('base64');
                return (await (await upload('/api/upload/document', { filename: `beleg ${i}.txt`, contentBase64 })).json()) as { document: { asn: number } };
            }),
        );
        assert.deepEqual(results.map((r) => r.document.asn).sort((a, b) => a - b), Array.from({ length: 25 }, (_, i) => i + 1));
    });
});
