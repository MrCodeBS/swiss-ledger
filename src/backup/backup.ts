import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { VaultRepository } from '../db/repository.ts';
import { localDate } from '../domain/local-date.ts';
import { isIntact, listFiles, writeSafely } from './files.ts';

const BACKUP_HOUR = 3;
const NIGHTS_KEPT = 30;
const STATUS_FILE = 'last-backup.json';

export interface LastBackup {
    finishedAt: string;
    files: number;
}

export interface BackupOptions {
    repo: VaultRepository;
    vaultDir: string;
    backupDir: string;
    now?: Date;
}

/** Once a night after 3:00. A computer that was off then catches up when it starts. */
export function isBackupDue(lastFinishedAt: string | null, now: Date): boolean {
    if (!lastFinishedAt) return true;
    const last = new Date(lastFinishedAt);
    const latestDue = new Date(now);
    latestDue.setHours(BACKUP_HOUR, 0, 0, 0);
    if (latestDue > now) latestDue.setDate(latestDue.getDate() - 1);
    return !(last >= latestDue && last <= now);
}

export function readLastBackup(backupDir: string): LastBackup | null {
    try {
        const status = JSON.parse(readFileSync(join(backupDir, STATUS_FILE), 'utf8')) as LastBackup;
        return Number.isNaN(Date.parse(status.finishedAt)) ? null : status;
    } catch {
        return null;
    }
}

/** A copy on the same disk is lost together with the original. */
export function isSameDisk(vaultDir: string, backupDir: string): boolean {
    try {
        return statSync(vaultDir).dev === statSync(backupDir).dev;
    } catch {
        return false;
    }
}

/** Copies originals that are not in the backup yet and returns how many. */
function copyNewOriginals(from: string, to: string): number {
    const damaged: string[] = [];
    let copied = 0;
    for (const name of listFiles(from)) {
        const source = join(from, name);
        const target = join(to, name);
        if (existsSync(target) && statSync(target).size === statSync(source).size) continue;
        const data = readFileSync(source);
        if (!isIntact(name, data)) {
            damaged.push(name);
            continue;
        }
        writeSafely(target, data);
        copied += 1;
    }
    if (damaged.length > 0) throw new Error(`These original files are damaged: ${damaged.join(', ')}`);
    return copied;
}

/**
 * Saves the database under today's date and copies new original files. The
 * database goes first: every document in it then has its file in the backup.
 */
export async function runBackup({ repo, vaultDir, backupDir, now = new Date() }: BackupOptions): Promise<{ newFiles: number }> {
    // Not created here: a missing folder usually means the USB stick is not connected.
    if (!existsSync(backupDir)) throw new Error(`Backup folder not found: ${backupDir}`);
    const databaseDir = join(backupDir, 'database');
    const originalsDir = join(backupDir, 'originals');
    mkdirSync(databaseDir, { recursive: true });
    mkdirSync(originalsDir, { recursive: true });

    const partial = join(databaseDir, 'database.partial');
    rmSync(partial, { force: true });
    await repo.backupTo(partial);
    renameSync(partial, join(databaseDir, `${localDate(now)}.${repo.backupExtension}`));

    const nights = listFiles(databaseDir).filter((name) => /^\d{4}-\d{2}-\d{2}\.(sqlite|dump)$/.test(name));
    for (const old of nights.slice(0, -NIGHTS_KEPT)) rmSync(join(databaseDir, old));

    const newFiles = copyNewOriginals(join(vaultDir, 'originals'), originalsDir);
    const status: LastBackup = { finishedAt: now.toISOString(), files: listFiles(originalsDir).length };
    writeSafely(join(backupDir, STATUS_FILE), Buffer.from(`${JSON.stringify(status)}\n`));
    return { newFiles };
}
