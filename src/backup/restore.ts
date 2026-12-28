import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createVaultRepository } from '../db/factory.ts';
import { writeSortedArchiveCopy } from '../dms/archive-copy.ts';
import { isIntact, listFiles, writeSafely } from './files.ts';
import { databaseName, loadPostgresDump } from './postgres-dump.ts';

export interface RestoreOptions {
    backupDir: string;
    vaultDir: string;
    sqlitePath?: string;
    databaseUrl?: string;
    /** A date such as 2026-12-28, or "latest". */
    day: string;
}

export interface RestoreResult {
    day: string;
    documents: number;
    /** Documents whose file is neither in the archive nor intact in the backup. */
    missingFiles: string[];
}

const timestamp = () => new Date().toISOString().replace(/\D/g, '').slice(0, 14);

function restoreSqlite(backup: string, sqlitePath: string): void {
    try {
        const db = new DatabaseSync(backup, { readOnly: true });
        try {
            const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
            if (row.integrity_check !== 'ok') throw new Error(row.integrity_check);
            db.prepare('SELECT COUNT(*) FROM documents').get();
        } finally {
            db.close();
        }
    } catch (err) {
        throw new Error(`This backup is damaged: ${basename(backup)} (${err instanceof Error ? err.message : err})`);
    }

    mkdirSync(dirname(sqlitePath), { recursive: true });
    const aside = `${sqlitePath}.before-restore-${timestamp()}`;
    // SQLite keeps the latest changes in the -wal file next to the database.
    for (const suffix of ['', '-wal', '-shm']) {
        if (existsSync(sqlitePath + suffix)) renameSync(sqlitePath + suffix, aside + suffix);
    }
    writeSafely(sqlitePath, readFileSync(backup));
}

/** Loads the backup into a new database and then swaps the names, so a failure changes nothing. */
async function restorePostgres(backup: string, databaseUrl: string): Promise<void> {
    const pg = (await import('pg')) as any;
    const Client = pg.Client ?? pg.default.Client;
    const admin = new URL(databaseUrl);
    admin.pathname = '/postgres';
    const client = new Client({ connectionString: admin.href });
    const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
    const current = databaseName(databaseUrl);
    const stamp = timestamp();
    const incoming = `${current}_restore_${stamp}`;
    const aside = `${current}_before_restore_${stamp}`;
    await client.connect();
    try {
        await client.query(`CREATE DATABASE ${quote(incoming)} TEMPLATE template0`);
        try {
            await loadPostgresDump(databaseUrl, incoming, backup);
            await client.query(`ALTER DATABASE ${quote(current)} RENAME TO ${quote(aside)}`);
        } catch (err) {
            await client.query(`DROP DATABASE ${quote(incoming)}`);
            throw err;
        }
        await client.query(`ALTER DATABASE ${quote(incoming)} RENAME TO ${quote(current)}`);
    } finally {
        await client.end();
    }
}

/** Brings back the database and every original file. Stop the app first. */
export async function restoreBackup(options: RestoreOptions): Promise<RestoreResult> {
    const { backupDir, vaultDir } = options;
    const databaseUrl = options.databaseUrl ?? '';
    const extension = databaseUrl ? 'dump' : 'sqlite';
    const databaseDir = join(backupDir, 'database');
    const days = listFiles(databaseDir)
        .map((name) => new RegExp(`^(\\d{4}-\\d{2}-\\d{2})\\.${extension}$`).exec(name)?.[1])
        .filter((day) => day !== undefined);
    const day = options.day === 'latest' ? days.at(-1) : days.find((d) => d === options.day);
    if (!day) throw new Error(`No backup for "${options.day}" in ${databaseDir}. There are: ${days.join(', ') || 'none'}`);

    const backup = join(databaseDir, `${day}.${extension}`);
    if (databaseUrl) await restorePostgres(backup, databaseUrl);
    else restoreSqlite(backup, options.sqlitePath ?? 'data/singhglobal.sqlite');

    const originalsDir = join(vaultDir, 'originals');
    mkdirSync(originalsDir, { recursive: true });
    for (const name of listFiles(join(backupDir, 'originals'))) {
        const target = join(originalsDir, name);
        if (existsSync(target) && isIntact(name, readFileSync(target))) continue;
        const data = readFileSync(join(backupDir, 'originals', name));
        if (isIntact(name, data)) writeSafely(target, data);
    }

    const repo = createVaultRepository({ databaseUrl, sqlitePath: options.sqlitePath });
    await repo.init();
    try {
        const documents = [...(await repo.searchDocuments('')).documents, ...(await repo.listTrash())];
        for (const doc of documents) writeSortedArchiveCopy(vaultDir, doc.storagePath, doc.sourceFile);
        const missingFiles = documents.filter((doc) => !existsSync(doc.sourceFile)).map((doc) => basename(doc.sourceFile));
        return { day, documents: documents.length, missingFiles };
    } finally {
        await repo.close();
    }
}
