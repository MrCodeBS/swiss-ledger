import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';

/** Writes next to the target first, so a power cut never leaves half a file under the real name. */
export function writeSafely(path: string, data: Buffer): void {
    const partial = `${path}.partial`;
    const fd = openSync(partial, 'w', 0o600);
    try {
        let written = 0;
        while (written < data.length) written += writeSync(fd, data, written);
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
    if (!readFileSync(partial).equals(data)) {
        rmSync(partial, { force: true });
        throw new Error(`The copy of ${path} does not match the original`);
    }
    renameSync(partial, path);
}

/** Originals start with the first 12 characters of their SHA-256 checksum. */
export function isIntact(name: string, data: Buffer): boolean {
    const expected = /^([0-9a-f]{12})_/.exec(name)?.[1];
    return !expected || createHash('sha256').update(data).digest('hex').startsWith(expected);
}

export function listFiles(dir: string): string[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && !entry.name.endsWith('.partial'))
        .map((entry) => entry.name)
        .sort();
}
