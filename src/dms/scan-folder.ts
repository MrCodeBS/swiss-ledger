import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { extname, join, parse } from 'node:path';

const EXTENSIONS = new Set(['.pdf', '.png', '.jpg', '.jpeg']);
const MAX_SCAN_BYTES = 100 * 1024 * 1024;
const CHECK_EVERY_MS = 5000;
/** Scanners pause between pages, so a file without its ending gets this long. */
const UNFINISHED_LIMIT_MS = 120_000;
const RETRY_AFTER_MS = 60_000;
const MAX_ATTEMPTS = 5;

/** The file itself is the problem, so trying again would not help. */
export class UnreadableScan extends Error {}

export interface ScanFolderOptions {
    dir: string;
    importScan: (bytes: Buffer, filename: string) => Promise<void>;
    onFailed?: (filename: string, reason: string) => Promise<void>;
    now?: () => number;
}

export interface ScanFolder {
    /** Looks at the folder once. Called every few seconds after start(). */
    check(): Promise<void>;
    countFailed(): number;
    start(): void;
    stop(): void;
}

interface SeenFile {
    size: number;
    modified: number;
    unchangedSince: number;
    attempts: number;
    nextTry: number;
}

function hasExpectedStart(bytes: Buffer, ext: string): boolean {
    if (ext === '.pdf') return bytes.subarray(0, 1024).includes('%PDF-');
    if (ext === '.png') return bytes.toString('latin1', 1, 4) === 'PNG';
    return bytes[0] === 0xff && bytes[1] === 0xd8;
}

function hasExpectedEnd(bytes: Buffer, ext: string): boolean {
    if (ext === '.pdf') return bytes.subarray(-2048).includes('%%EOF');
    if (ext === '.png') return bytes.subarray(-12).includes('IEND');
    return bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
}

/** Moves a file without replacing one of the same name. */
function moveInto(folder: string, path: string, filename: string): void {
    const { name, ext } = parse(filename);
    let target = join(folder, filename);
    for (let n = 2; existsSync(target); n += 1) target = join(folder, `${name}-${n}${ext}`);
    renameSync(path, target);
}

/** Imports PDFs and images that a scanner puts into a folder. */
export function createScanFolder({ dir, importScan, onFailed, now = Date.now }: ScanFolderOptions): ScanFolder {
    const doneDir = join(dir, 'done');
    const failedDir = join(dir, 'failed');
    const seen = new Map<string, SeenFile>();
    let timer: NodeJS.Timeout | undefined;
    let stopped = false;
    let lastProblem = '';

    async function handle(filename: string): Promise<void> {
        const path = join(dir, filename);
        const stat = lstatSync(path);
        // Also skips links, which could point at files outside the folder.
        if (!stat.isFile()) return;

        const file = seen.get(filename);
        if (!file || file.size !== stat.size || file.modified !== stat.mtimeMs) {
            seen.set(filename, { size: stat.size, modified: stat.mtimeMs, unchangedSince: now(), attempts: 0, nextTry: 0 });
            return;
        }
        if (now() < file.nextTry) return;

        const unfinishedTooLong = now() - file.unchangedSince >= UNFINISHED_LIMIT_MS;
        try {
            if (stat.size > MAX_SCAN_BYTES) throw new UnreadableScan('larger than 100 MB');
            const bytes = readFileSync(path);
            const ext = extname(filename).toLowerCase();
            const startsRight = hasExpectedStart(bytes, ext);
            // Some systems reserve the full size first, so a wrong start can also mean "still copying".
            if (!(startsRight && hasExpectedEnd(bytes, ext)) && !unfinishedTooLong) return;
            if (!startsRight) throw new UnreadableScan(`not a ${ext.slice(1).toUpperCase()} file`);

            await importScan(bytes, filename);

            // A scanner that reuses names may have replaced the file by now.
            const after = lstatSync(path);
            if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) return;
            moveInto(doneDir, path, filename);
            seen.delete(filename);
        } catch (err) {
            if (stopped) return;
            const reason = err instanceof Error ? err.message : String(err);
            file.attempts += 1;
            if (!(err instanceof UnreadableScan) && file.attempts < MAX_ATTEMPTS) {
                file.nextTry = now() + RETRY_AFTER_MS;
                console.warn(`Scan ${JSON.stringify(filename)} will be tried again: ${reason}`);
                return;
            }
            // If the move fails as well, leave the file alone until it changes.
            file.nextTry = Infinity;
            console.warn(`Scan ${JSON.stringify(filename)} was not imported: ${reason}`);
            moveInto(failedDir, path, filename);
            seen.delete(filename);
            await onFailed?.(filename, reason);
        }
    }

    async function check(): Promise<void> {
        try {
            mkdirSync(doneDir, { recursive: true });
            mkdirSync(failedDir, { recursive: true });
            const names = readdirSync(dir)
                .filter((name) => !name.startsWith('.') && EXTENSIONS.has(extname(name).toLowerCase()))
                .sort();
            for (const name of seen.keys()) {
                if (!names.includes(name)) seen.delete(name);
            }
            let problem = '';
            for (const name of names) {
                if (stopped) return;
                try {
                    await handle(name);
                } catch (err) {
                    problem = `Scan folder: ${err instanceof Error ? err.message : err}`;
                }
            }
            report(problem);
        } catch (err) {
            report(`Scan folder: ${err instanceof Error ? err.message : err}`);
        }
    }

    /** Logs a problem once instead of every five seconds. */
    function report(problem: string): void {
        if (problem && problem !== lastProblem) console.warn(problem);
        lastProblem = problem;
    }

    async function loop(): Promise<void> {
        await check();
        if (!stopped) timer = setTimeout(() => void loop(), CHECK_EVERY_MS);
    }

    return {
        check,
        countFailed() {
            try {
                return readdirSync(failedDir).filter((name) => !name.startsWith('.')).length;
            } catch {
                return 0;
            }
        },
        start() {
            void loop();
        },
        stop() {
            stopped = true;
            clearTimeout(timer);
        },
    };
}
