import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isBackupDue, readLastBackup, runBackup } from '../src/backup/backup.ts';
import { restoreBackup } from '../src/backup/restore.ts';
import { SqliteVaultRepository } from '../src/db/sqlite-repository.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

interface Place { dir: string; sqlitePath: string; vaultDir: string; backupDir: string }

async function withPlace(run: (place: Place) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'backup-'));
    const backupDir = join(dir, 'usb');
    mkdirSync(backupDir);
    try {
        await run({ dir, sqlitePath: join(dir, 'data', 'x.sqlite'), vaultDir: join(dir, 'vault'), backupDir });
    } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

async function withApp(place: Place, run: (call: (method: string, path: string, body?: unknown) => Promise<{ status: number; data: any }>) => Promise<void>, backupDir?: string): Promise<void> {
    const server = createSinghGlobalServer({ sqlitePath: place.sqlitePath, vaultDir: place.vaultDir, seedFixtures: false, backupDir });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
        await run(async (method, path, body) => {
            const res = await fetch(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
            return { status: res.status, data: await res.json() };
        });
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
}

const upload = (n: number) => ({ filename: `beleg-${n}.txt`, contentBase64: Buffer.from(`Quittung ${n}\nTotal CHF ${n}.00\n`).toString('base64') });
const night = (day: string) => new Date(`${day}T03:10:00`);

test('a backup runs once a night, and right away when there is none', () => {
    assert.equal(isBackupDue(null, new Date('2026-12-28T14:00:00')), true);
    const last = night('2026-12-28').toISOString();
    assert.equal(isBackupDue(last, new Date('2026-12-28T23:59:00')), false);
    assert.equal(isBackupDue(last, new Date('2026-12-29T02:59:00')), false);
    assert.equal(isBackupDue(last, new Date('2026-12-29T03:00:00')), true);
    assert.equal(isBackupDue(new Date('2026-12-28T01:00:00').toISOString(), new Date('2026-12-28T03:00:00')), true);
    assert.equal(isBackupDue(new Date('2027-05-01T10:00:00').toISOString(), new Date('2026-12-28T04:00:00')), true, 'the clock was wrong');
});

test('everything comes back after the data is lost', async () => {
    await withPlace(async (place) => {
        await withApp(place, async (call) => {
            for (const n of [1, 2, 3]) await call('POST', '/api/upload/document', upload(n));
            await call('DELETE', '/api/documents/2');
        });
        const repo = new SqliteVaultRepository(place.sqlitePath);
        await repo.init();
        await runBackup({ repo, ...place, now: night('2026-12-28') });
        await repo.close();
        assert.ok(existsSync(join(place.backupDir, 'database', '2026-12-28.sqlite')));

        rmSync(join(place.dir, 'data'), { recursive: true });
        rmSync(place.vaultDir, { recursive: true });
        const result = await restoreBackup({ ...place, day: 'latest' });
        assert.deepEqual(result, { day: '2026-12-28', documents: 3, missingFiles: [] });

        await withApp(place, async (call) => {
            const { data } = await call('GET', '/api/overview');
            assert.deepEqual([data.dms.documents.map((d: { asn: number }) => d.asn).sort(), data.trashCount], [[1, 3], 1]);
            assert.equal((await call('POST', '/api/trash/2/restore')).status, 200);
            assert.deepEqual((await call('GET', '/api/audit')).data.problems, []);
        });
        assert.equal(readdirSync(join(place.vaultDir, 'archive'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length, 3);
    });
});

test('restoring keeps the current database aside and refuses a damaged file', async () => {
    await withPlace(async (place) => {
        await withApp(place, async (call) => void (await call('POST', '/api/upload/document', upload(1))));
        const repo = new SqliteVaultRepository(place.sqlitePath);
        await repo.init();
        await runBackup({ repo, ...place, now: night('2026-12-28') });
        await repo.close();
        await restoreBackup({ ...place, day: '2026-12-28' });
        assert.ok(readdirSync(join(place.dir, 'data')).some((f) => f.includes('before-restore')));

        const [original] = readdirSync(join(place.backupDir, 'originals'));
        writeFileSync(join(place.backupDir, 'originals', original), 'damaged');
        rmSync(join(place.vaultDir, 'originals', original));
        assert.deepEqual((await restoreBackup({ ...place, day: 'latest' })).missingFiles, [original]);

        const before = readFileSync(place.sqlitePath);
        writeFileSync(join(place.backupDir, 'database', '2026-12-29.sqlite'), 'not a database');
        await assert.rejects(restoreBackup({ ...place, day: 'latest' }), /damaged/);
        assert.deepEqual(readFileSync(place.sqlitePath), before, 'a bad backup changes nothing');
        await assert.rejects(restoreBackup({ ...place, day: '2020-01-01' }), /No backup/);
        await assert.rejects(restoreBackup({ ...place, day: '../x' }), /No backup/);
    });
});

test('the newest 30 nights are kept, and files are copied once', async () => {
    await withPlace(async (place) => {
        await withApp(place, async (call) => void (await call('POST', '/api/upload/document', upload(1))));
        const repo = new SqliteVaultRepository(place.sqlitePath);
        await repo.init();
        mkdirSync(join(place.backupDir, 'database'));
        for (let day = 1; day <= 30; day += 1) writeFileSync(join(place.backupDir, 'database', `2026-11-${String(day).padStart(2, '0')}.sqlite`), 'x');
        writeFileSync(join(place.backupDir, 'database', 'my-own-file.txt'), 'x');
        assert.equal((await runBackup({ repo, ...place, now: night('2026-12-28') })).newFiles, 1);
        assert.equal((await runBackup({ repo, ...place, now: night('2026-12-28') })).newFiles, 0);
        await repo.close();
        const files = readdirSync(join(place.backupDir, 'database')).sort();
        assert.deepEqual([files.length, files[0], files.at(-2), files.at(-1)], [31, '2026-11-02.sqlite', '2026-12-28.sqlite', 'my-own-file.txt']);
        assert.equal(readLastBackup(place.backupDir)?.finishedAt, night('2026-12-28').toISOString());
    });
});

test('an original that was damaged on disk does not replace a good copy', async () => {
    await withPlace(async (place) => {
        await withApp(place, async (call) => void (await call('POST', '/api/upload/document', upload(1))));
        const [original] = readdirSync(join(place.vaultDir, 'originals'));
        writeFileSync(join(place.vaultDir, 'originals', original), 'bit rot');
        const repo = new SqliteVaultRepository(place.sqlitePath);
        await repo.init();
        await assert.rejects(runBackup({ repo, ...place, now: night('2026-12-28') }), new RegExp(`damaged.*${original}`));
        await repo.close();
        assert.equal(readLastBackup(place.backupDir), null, 'an incomplete backup does not count');
    });
});

test('the app makes a backup by itself and shows when one fails', async () => {
    await withPlace(async (place) => {
        await withApp(place, async (call) => {
            await call('POST', '/api/upload/document', upload(1));
            const overview = async () => (await call('GET', '/api/overview')).data;
            for (let i = 0; i < 50 && !(await overview()).backup.lastAt; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
            const { backup } = await overview();
            assert.deepEqual([typeof backup.lastAt, backup.error, backup.sameDisk], ['string', null, true]);
            assert.equal((await call('POST', '/api/backup')).status, 200);
            rmSync(place.backupDir, { recursive: true, force: true });
            const failed = await call('POST', '/api/backup');
            assert.equal(failed.status, 500);
            assert.match((await call('GET', '/api/overview')).data.backup.error, /not found/);
            const actions = (await call('GET', '/api/audit')).data.entries.map((e: { action: string }) => e.action);
            assert.ok(actions.includes('backup_failed') && actions.includes('backup_finished'));
        }, place.backupDir);
        await withApp(place, async (call) => {
            assert.equal((await call('GET', '/api/overview')).data.backup, null);
            assert.equal((await call('POST', '/api/backup')).status, 404);
        });
    });
});

test('the restore command asks for --yes before it changes anything', async () => {
    await withPlace(async (place) => {
        const run = spawnSync(process.execPath, ['src/cli/restore.ts', 'latest'], {
            encoding: 'utf8', env: { ...process.env, DATABASE_URL: '', BACKUP_DIR: place.backupDir, SQLITE_PATH: place.sqlitePath, DMS_VAULT_DIR: place.vaultDir },
        });
        assert.equal(run.status, 1);
        assert.match(run.stderr, /--yes/);
    });
});
