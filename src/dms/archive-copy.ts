import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Puts a copy of the original into the folder sorted by year and category. */
export function writeSortedArchiveCopy(vaultDir: string, storagePath: string, originalPath: string): void {
    if (!storagePath || !existsSync(originalPath)) return;
    const destPath = join(vaultDir, 'archive', storagePath);
    mkdirSync(dirname(destPath), { recursive: true });
    copyFileSync(originalPath, destPath);
}
