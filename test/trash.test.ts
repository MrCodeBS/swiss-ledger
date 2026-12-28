import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSinghGlobalServer } from '../src/web/server.ts';

interface Doc { asn: number; correspondent: string }
interface TrashItem extends Doc { deletedAt: string; keepUntil: string | null }

const invoice = (number: string) => `Muster Handwerk GmbH
Rechnungsnummer: ${number}
Rechnungsdatum: 01.12.2026
Zahlbar innert 30 Tagen
Rechnungsbetrag CHF 108.10
IBAN CH93 0076 2011 6238 5295 7
`;
const letter = 'Liebe Mieterinnen und Mieter\nBrief vom 03.02.2026\nDie Waschkueche bleibt am Montag geschlossen.\nFreundliche Gruesse\n';

async function withApp(run: (app: { api: typeof api; upload: typeof upload; vault: string }) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'trash-'));
    const vault = join(dir, 'vault');
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: vault, seedFixtures: false });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
        await run({ api, upload, vault });
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

let base = '';
// biome-ignore lint: test helper
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
    const res = await fetch(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
}

async function upload(filename: string, text: string) {
    const { data } = await api('POST', '/api/upload/document', { filename, contentBase64: Buffer.from(text).toString('base64') });
    return data as { document: Doc; duplicate: boolean; restored: boolean; invoiceCheck: { decision: string } | null };
}

const filesIn = (dir: string) => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length : 0);

test('a document in the trash is hidden everywhere and can be restored', async () => {
    await withApp(async ({ api, upload, vault }) => {
        await upload('a.txt', invoice('T-1'));
        assert.equal((await api('DELETE', '/api/documents/1')).status, 200);

        const overview = (await api('GET', '/api/overview')).data;
        assert.deepEqual([overview.dms.documents, overview.triage, overview.exportYears, overview.trashCount], [[], [], [], 1]);
        assert.deepEqual((await api('GET', '/api/dms/search?q=handwerk')).data.documents, []);
        assert.equal((await fetch(`${base}/api/documents/1/file`)).status, 404);
        assert.equal((await api('GET', '/api/documents/1/text')).status, 404);
        assert.equal((await api('PATCH', '/api/documents/1', { docType: 'LETTER' })).status, 404);
        assert.equal((await api('POST', '/api/triage/ASN-000001', { decision: 'PAY' })).status, 404);
        assert.equal((await api('DELETE', '/api/documents/1')).status, 404);

        const items = (await api('GET', '/api/trash')).data.documents as TrashItem[];
        assert.deepEqual(items.map((d) => [d.asn, d.keepUntil]), [[1, '2036-12-31']]);
        assert.equal(filesIn(join(vault, 'originals')), 1, 'the file stays');

        assert.equal((await api('POST', '/api/trash/1/restore')).status, 200);
        const after = (await api('GET', '/api/overview')).data;
        assert.deepEqual([after.dms.documents.length, after.triage.length, after.trashCount], [1, 1, 0]);
        assert.equal((await api('POST', '/api/trash/1/restore')).status, 404);
    });
});

test('an invoice in the trash does not make the next one a duplicate', async () => {
    await withApp(async ({ api, upload }) => {
        assert.equal((await upload('a.txt', invoice('T-1'))).invoiceCheck?.decision, 'PAY');
        await api('DELETE', '/api/documents/1');
        assert.equal((await upload('b.txt', `${invoice('T-1')}Seite 1\n`)).invoiceCheck?.decision, 'PAY');
    });
});

test('uploading a file again takes it out of the trash', async () => {
    await withApp(async ({ api, upload }) => {
        await upload('a.txt', letter);
        await api('DELETE', '/api/documents/1');
        const again = await upload('renamed.txt', letter);
        assert.deepEqual([again.document.asn, again.duplicate, again.restored], [1, true, true]);
        assert.deepEqual((await api('GET', '/api/trash')).data.documents, []);
        assert.equal((await upload('a.txt', letter)).restored, false);
    });
});

test('deleting forever needs a second yes while the document should be kept', async () => {
    await withApp(async ({ api, upload, vault }) => {
        await upload('a.txt', invoice('T-1'));
        assert.equal((await api('DELETE', '/api/trash/1')).status, 404, 'only from the trash');
        await api('DELETE', '/api/documents/1');

        const refused = await api('DELETE', '/api/trash/1');
        assert.deepEqual([refused.status, refused.data.keepUntil], [409, '2036-12-31']);
        assert.equal((await api('GET', '/api/trash')).data.documents.length, 1);

        assert.equal((await api('DELETE', '/api/trash/1?early=yes')).status, 200);
        assert.deepEqual((await api('GET', '/api/trash')).data.documents, []);
        assert.deepEqual([filesIn(join(vault, 'originals')), filesIn(join(vault, 'archive'))], [0, 0]);

        const last = (await api('GET', '/api/audit')).data.entries[0];
        assert.deepEqual([last.action, last.details.asn, last.details.early], ['delete_document', 1, true]);

        // A number on a paper folder must never point to another document.
        assert.equal((await upload('b.txt', invoice('T-2'))).document.asn, 2);
        assert.equal((await upload('a.txt', invoice('T-1'))).document.asn, 3);
    });
});

test('a certificate is never offered for deletion', async () => {
    await withApp(async ({ api, upload }) => {
        await upload('a.txt', 'Zertifikat\nHans Muster hat den Kurs am 03.02.2001 erfolgreich abgeschlossen.\n');
        await api('DELETE', '/api/documents/1');
        const [item] = (await api('GET', '/api/trash')).data.documents;
        assert.deepEqual([item.docType, item.keepUntil], ['CERTIFICATE', 'always']);
        const refused = await api('DELETE', '/api/trash/1');
        assert.deepEqual([refused.status, refused.data.keepUntil], [409, 'always']);
        assert.match(refused.data.error, /permanently/);
        assert.equal((await api('DELETE', '/api/trash/1?early=yes')).status, 200);
    });
});

test('a letter without an amount can be deleted right away', async () => {
    await withApp(async ({ api, upload }) => {
        await upload('a.txt', letter);
        await api('PATCH', '/api/documents/1', { docType: 'LETTER' });
        await api('DELETE', '/api/documents/1');
        assert.equal((await api('GET', '/api/trash')).data.documents[0].keepUntil, null);
        assert.equal((await api('DELETE', '/api/trash/1')).status, 200);
    });
});
