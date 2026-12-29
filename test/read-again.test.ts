import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SqliteVaultRepository } from '../src/db/sqlite-repository.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const LETTER = 'Sanitas Krankenversicherung\nVERSICHERUNGSPOLICE\nPolicennummer: 11-222-333\nZürich, 03.02.2026\nJahresfranchise CHF 300.-';

test('a document whose text was missing can be read again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'read-again-'));
    const sqlitePath = join(dir, 'x.sqlite');
    const server = createSinghGlobalServer({ sqlitePath, vaultDir: join(dir, 'vault'), seedFixtures: false });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    // biome-ignore lint: test helper
    const send = async (method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> => {
        const res = await fetch(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, data: await res.json() };
    };
    const upload = async (filename: string, text: string, fields = {}) =>
        (await send('POST', '/upload/document', { filename, contentBase64: Buffer.from(text).toString('base64'), ...fields })).data.document;
    const store = new SqliteVaultRepository(sqlitePath);
    /** As if the text recognition had failed during the upload. */
    const forget = async (asn: number, details: Parameters<typeof store.updateDocumentMetadata>[1]) => {
        await store.init();
        await store.saveDocumentText(asn, '');
        await store.updateDocumentMetadata(asn, details);
        await store.close();
    };
    const noText = async () => (await send('GET', '/overview')).data.dms.documents.filter((d: { noText: boolean }) => d.noText).map((d: { asn: number }) => d.asn);
    try {
        const empty = await upload('photo.txt', ' \n ');
        assert.equal(empty.noText, true, 'the answer to the upload says so');
        const scan = await upload('PP Zurich.txt', LETTER);
        assert.equal(scan.noText, false);
        const typed = await upload('typed.txt', `${LETTER}\n2`);
        assert.deepEqual(await noText(), [empty.asn]);

        await forget(scan.asn, { docType: 'LETTER', correspondent: 'PP Zurich', date: '2026-12-29', tags: ['2026', 'letter', 'wichtig'], guessed: ['sender', 'date'] });
        await forget(typed.asn, { docType: 'CONTRACT', correspondent: 'Mein Vertrag', date: '2025-01-01', tags: ['eigenes'], guessed: [] });
        assert.deepEqual((await noText()).sort(), [empty.asn, scan.asn, typed.asn]);

        const again = await send('POST', `/documents/${scan.asn}/read-again`);
        assert.equal(again.status, 200);
        assert.equal(again.data.found, true);
        const { docType, correspondent, date, tags, guessed } = again.data.document;
        assert.deepEqual([docType, correspondent, date, guessed], ['INSURANCE', 'Sanitas Krankenversicherung', '2026-02-03', []]);
        assert.ok(tags.includes('wichtig') && !tags.includes('letter'), tags.join());
        assert.ok(existsSync(join(dir, 'vault', 'archive', again.data.document.storagePath)));
        assert.ok((await send('GET', '/insurance')).data.suggestions.some((s: { asn: number }) => s.asn === scan.asn));
        assert.match((await send('GET', `/documents/${scan.asn}/text`)).data.text, /Jahresfranchise/);

        const kept = (await send('POST', `/documents/${typed.asn}/read-again`)).data.document;
        assert.deepEqual([kept.docType, kept.correspondent, kept.date, kept.tags.includes('eigenes')], ['CONTRACT', 'Mein Vertrag', '2025-01-01', true], 'what you typed stays');

        const still = await send('POST', `/documents/${empty.asn}/read-again`);
        assert.deepEqual([still.status, still.data.found], [200, false]);
        assert.deepEqual(await noText(), [empty.asn]);
        assert.equal((await send('POST', '/documents/999/read-again')).status, 404);
        const { entries, problems } = (await send('GET', '/audit')).data;
        assert.deepEqual(problems, []);
        assert.ok(entries.some((e: { action: string }) => e.action === 'read_document_again'));
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
