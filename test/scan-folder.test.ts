import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createScanFolder, UnreadableScan } from '../src/dms/scan-folder.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const PHOTO = 'test/files/qr-invoice.jpg';
const photo = readFileSync(PHOTO);

function setUp(t: TestContext, importScan?: (bytes: Buffer, name: string) => Promise<void>) {
    t.mock.method(console, 'warn', () => {});
    const dir = mkdtempSync(join(tmpdir(), 'scan-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const imported: string[] = [];
    const failed: string[] = [];
    const clock = { ms: 0 };
    const folder = createScanFolder({
        dir,
        now: () => clock.ms,
        importScan: importScan ?? (async (_bytes, name) => void imported.push(name)),
        onFailed: async (name, reason) => void failed.push(`${name}: ${reason}`),
    });
    const checkAfter = async (seconds: number) => {
        clock.ms += seconds * 1000;
        await folder.check();
    };
    return { dir, imported, failed, folder, checkAfter };
}

test('waits until a scan is complete and never replaces an earlier file', async (t) => {
    const { dir, imported, checkAfter } = setUp(t);
    const path = join(dir, 'scan.jpg');

    writeFileSync(path, photo.subarray(0, 5000));
    for (let i = 0; i < 4; i += 1) await checkAfter(5);
    writeFileSync(path, Buffer.alloc(photo.length));
    for (let i = 0; i < 4; i += 1) await checkAfter(5);
    assert.deepEqual(imported, [], 'a half-written file was imported');

    writeFileSync(path, photo);
    await checkAfter(5);
    await checkAfter(5);
    assert.deepEqual(imported, ['scan.jpg']);
    assert.ok(!existsSync(path));

    writeFileSync(path, photo);
    await checkAfter(5);
    await checkAfter(5);
    assert.deepEqual(readdirSync(join(dir, 'done')).sort(), ['scan-2.jpg', 'scan.jpg']);
});

test('moves files that are not what they claim to be, and leaves other files alone', async (t) => {
    const { dir, imported, failed, folder, checkAfter } = setUp(t);
    writeFileSync(join(dir, 'fake.pdf'), 'hello');
    writeFileSync(join(dir, 'empty.png'), '');
    writeFileSync(join(dir, 'notes.docx'), 'x');
    writeFileSync(join(dir, '.hidden.pdf'), 'x');
    await checkAfter(5);
    await checkAfter(5);
    assert.deepEqual(failed, []);
    await checkAfter(130);
    assert.deepEqual(failed, ['empty.png: not a PNG file', 'fake.pdf: not a PDF file']);
    assert.equal(folder.countFailed(), 2);
    assert.deepEqual(imported, []);
    assert.ok(existsSync(join(dir, 'notes.docx')) && existsSync(join(dir, '.hidden.pdf')));
});

test('tries again when the database is down, but not when the scan is unreadable', async (t) => {
    let calls = 0;
    const down = setUp(t, async () => {
        calls += 1;
        if (calls < 3) throw new Error('connection refused');
    });
    copyFileSync(PHOTO, join(down.dir, 'a.jpg'));
    await down.checkAfter(5);
    await down.checkAfter(5);
    await down.checkAfter(5);
    assert.equal(calls, 1, 'must wait before trying again');
    await down.checkAfter(61);
    await down.checkAfter(61);
    assert.deepEqual(readdirSync(join(down.dir, 'done')), ['a.jpg']);
    assert.deepEqual(down.failed, []);
});

test('an unreadable scan is moved right away and a replaced file is not lost', async (t) => {
    const blank = setUp(t, async () => {
        throw new UnreadableScan('no text or QR code found');
    });
    copyFileSync(PHOTO, join(blank.dir, 'blank.jpg'));
    await blank.checkAfter(5);
    await blank.checkAfter(5);
    assert.deepEqual(blank.failed, ['blank.jpg: no text or QR code found']);

    const sizes: number[] = [];
    const next = Buffer.concat([photo, Buffer.from([0xff, 0xd9])]);
    const reused = setUp(t, async (bytes) => {
        sizes.push(bytes.length);
        if (sizes.length === 1) writeFileSync(join(reused.dir, 'scan.jpg'), next);
    });
    copyFileSync(PHOTO, join(reused.dir, 'scan.jpg'));
    for (let i = 0; i < 4; i += 1) await reused.checkAfter(5);
    assert.deepEqual(sizes, [photo.length, next.length]);
});

test('the running app files a scan and marks it as such', { timeout: 40_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'scan-app-'));
    const scanDir = join(dir, 'scans');
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault'), scanDir });
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    copyFileSync(PHOTO, join(scanDir, 'Rechnung Müller.jpg'));
    while (!existsSync(join(scanDir, 'done', 'Rechnung Müller.jpg'))) await new Promise((r) => setTimeout(r, 250));

    const overview = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/overview`)).json();
    const found = overview.dms.documents.find((d: { correspondent: string }) => d.correspondent === 'Elektro Müller GmbH');
    assert.equal(found?.amountFormatted, '342.80');
    assert.equal(overview.failedScans, 0);
});
