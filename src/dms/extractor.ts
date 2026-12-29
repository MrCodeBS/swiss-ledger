import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';

function unescapePdfLiteral(raw: string): string {
    let out = '';
    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i];
        if (ch !== '\\') {
            out += ch;
            continue;
        }
        i += 1;
        if (i >= raw.length) break;
        const next = raw[i];
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else if (next === 'b') out += '\b';
        else if (next === 'f') out += '\f';
        else if (next >= '0' && next <= '7') {
            let oct = next;
            for (let k = 0; k < 2 && i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7'; k += 1) {
                i += 1;
                oct += raw[i];
            }
            out += String.fromCharCode(parseInt(oct, 8));
        } else {
            out += next;
        }
    }
    return out;
}

function decodePdfHexString(raw: string): string {
    const hex = raw.replace(/\s+/g, '');
    const buf = Buffer.from(hex.length % 2 === 0 ? hex : `${hex}0`, 'hex');
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
        let out = '';
        for (let i = 2; i + 1 < buf.length; i += 2) {
            out += String.fromCharCode((buf[i] << 8) | buf[i + 1]);
        }
        return out;
    }
    return buf.toString('latin1');
}

/** Kerning this wide inside a TJ array is a visual word gap. */
const WORD_GAP = -200;

/**
 * Collects the strings shown by Tj, TJ, ' and ". Reads the stream once from
 * start to end, so hostile input cannot trigger regex backtracking.
 */
function extractTextFromPdfContentStream(content: string): string {
    const parts: string[] = [];
    let pending = '';
    let i = 0;
    while (i < content.length) {
        const ch = content[i];
        if (ch === '(') {
            const start = i + 1;
            let depth = 1;
            i += 1;
            while (i < content.length && depth > 0) {
                if (content[i] === '\\') i += 1;
                else if (content[i] === '(') depth += 1;
                else if (content[i] === ')') depth -= 1;
                i += 1;
            }
            if (depth === 0) pending += unescapePdfLiteral(content.slice(start, i - 1));
        } else if (ch === '<') {
            const start = i + 1;
            i += 1;
            while (i < content.length && /[0-9A-Fa-f\s]/.test(content[i])) i += 1;
            if (content[i] === '>') {
                pending += decodePdfHexString(content.slice(start, i));
                i += 1;
            }
        } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
            const start = i;
            i += 1;
            while (i < content.length && /[0-9.]/.test(content[i])) i += 1;
            if (pending && Number(content.slice(start, i)) <= WORD_GAP) pending += ' ';
        } else if (/[A-Za-z'"]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < content.length && /[A-Za-z0-9*]/.test(content[i])) i += 1;
            const operator = content.slice(start, i);
            if ((operator === 'Tj' || operator === 'TJ' || operator === "'" || operator === '"') && pending.trim()) {
                parts.push(pending);
            }
            pending = '';
        } else {
            i += 1;
        }
    }
    return parts.join('\n');
}

// Limits on decompressed data, so a tiny upload cannot expand to gigabytes.
const MAX_STREAM_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_INFLATED_BYTES = 32 * 1024 * 1024;
const MAX_TEXT_CHARS = 1_000_000;
const MAX_DICTIONARY_CHARS = 4096;

function extractTextFromPdfBuffer(buf: Buffer): string {
    const latin = buf.toString('latin1');
    const chunks: string[] = [];
    let textChars = 0;
    let inflateBudget = MAX_TOTAL_INFLATED_BYTES;

    let cursor = 0;
    while (cursor < buf.length && inflateBudget > 0 && textChars < MAX_TEXT_CHARS) {
        const streamStart = latin.indexOf('stream', cursor);
        if (streamStart < 0) break;

        let dataStart = streamStart + 6;
        if (latin[dataStart] === '\r' && latin[dataStart + 1] === '\n') dataStart += 2;
        else if (latin[dataStart] === '\n' || latin[dataStart] === '\r') dataStart += 1;
        else {
            cursor = streamStart + 6;
            continue;
        }

        const streamEnd = latin.indexOf('endstream', dataStart);
        if (streamEnd < 0) break;

        const before = latin.slice(Math.max(cursor, streamStart - MAX_DICTIONARY_CHARS), streamStart);
        const dictionary = before.slice(Math.max(0, before.lastIndexOf(' obj')));
        const rawStream = buf.subarray(dataStart, streamEnd);
        cursor = streamEnd + 9;

        if (/\/Subtype\s*\/Image\b/.test(dictionary)) continue;

        let decoded: Buffer;
        if (/\/FlateDecode\b/.test(dictionary)) {
            const limit = Math.min(MAX_STREAM_BYTES, inflateBudget);
            try {
                // Bytes after the zlib data, such as the line break before
                // "endstream", are ignored by inflateSync.
                decoded = inflateSync(rawStream, { maxOutputLength: limit });
                inflateBudget -= decoded.length;
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') inflateBudget -= limit;
                continue;
            }
        } else if (/\/Filter\b/.test(dictionary)) {
            continue;
        } else {
            decoded = rawStream;
        }

        const text = extractTextFromPdfContentStream(decoded.toString('latin1'));
        if (text.trim()) {
            chunks.push(text);
            textChars += text.length;
        }
    }

    return chunks.join('\n').slice(0, MAX_TEXT_CHARS).trim();
}

/**
 * Fonts with embedded glyph codes decode to control characters or symbols
 * rather than words. Such text must not suppress pdftotext.
 */
export function looksReadable(text: string): boolean {
    const visible = text.replace(/\s/g, '');
    if (!visible) return false;
    const control = visible.match(/[\u0000-\u001f\u007f-\u009f\ufffd]/g)?.length ?? 0;
    const alphanumeric = visible.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
    return control / visible.length < 0.05 && alphanumeric / visible.length > 0.5;
}

/** Returns stdout, or null when the tool is missing, fails or times out. */
export type RunTool = (command: string, args: readonly string[], timeout: number) => Promise<string | null>;

const execute = promisify(execFile);
const runTool: RunTool = async (command, args, timeout) => {
    try {
        return (await execute(command, args, { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 })).stdout;
    } catch (err) {
        logFailure(command, err as { code?: unknown; signal?: unknown; killed?: boolean });
        return null;
    }
};

const logged = new Set<string>();
/** Without this, a scan that cannot be read looks like an empty page. Each reason is logged once. */
function logFailure(command: string, { code, signal, killed }: { code?: unknown; signal?: unknown; killed?: boolean }): void {
    const reason = code === 'ENOENT' ? 'is not installed' : killed ? 'took too long' : `stopped with ${signal ?? code}`;
    const message = `${command} ${reason}. Text in scans may be missing.`;
    if (!logged.has(message)) console.warn(message);
    logged.add(message);
}

const MAX_OCR_PAGES = 10;
const OCR_TIME_LIMIT_MS = 90_000;
/** Longest side of a rendered page, about 300 dpi for A4. */
const OCR_PAGE_PIXELS = 3500;
/** A scanned page can still carry a page number or a stamp as real text. */
const MIN_PAGE_CHARS = 20;

// One scan at a time: text recognition needs a lot of memory on a small computer.
let lastOcr: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(job: () => Promise<T>): Promise<T> {
    const result = lastOcr.then(job);
    lastOcr = result.catch(() => {});
    return result;
}

/** Mode 1 also detects pages that were scanned sideways or upside down. */
async function ocrImage(imagePath: string, timeout: number, run: RunTool): Promise<string> {
    return ((await run('tesseract', [imagePath, 'stdout', '-l', 'deu+eng+fra+ita', '--psm', '1'], timeout)) ?? '').trim();
}

function isScannedPage(pageText: string): boolean {
    return pageText.replace(/\s/g, '').length < MIN_PAGE_CHARS || !looksReadable(pageText);
}

async function readPdf(pdfPath: string, nativeText: string, workDir: string, run: RunTool): Promise<string> {
    // pdftotext ends every page with a form feed.
    const pages = ((await run('pdftotext', ['-enc', 'UTF-8', '-layout', pdfPath, '-'], 8000)) ?? '').split('\f').slice(0, -1);
    const scanned = pages.flatMap((text, i) => (isScannedPage(text) ? [i] : [])).slice(0, MAX_OCR_PAGES);

    const recognised = new Map<number, string>();
    if (scanned.length > 0) {
        await oneAtATime(async () => {
            const deadline = Date.now() + OCR_TIME_LIMIT_MS;
            for (const i of scanned) {
                const target = join(workDir, `page-${i + 1}`);
                const pageArgs = ['-f', `${i + 1}`, '-l', `${i + 1}`, '-singlefile'];
                // Uncompressed: saving a scan as PNG takes 16 seconds a page on a Raspberry Pi.
                const saved = await run('pdftoppm', [...pageArgs, '-scale-to', `${OCR_PAGE_PIXELS}`, '-gray', pdfPath, target], 30_000);
                const timeout = deadline - Date.now();
                if (timeout <= 0) break;
                // A page that was only half saved cannot be read.
                if (saved !== null && existsSync(`${target}.pgm`)) recognised.set(i, await ocrImage(`${target}.pgm`, timeout, run));
                rmSync(`${target}.pgm`, { force: true });
            }
        });
    }

    if (looksReadable(nativeText)) return [nativeText, ...recognised.values()].filter(Boolean).join('\n');
    return pages
        .map((text, i) => recognised.get(i) || (looksReadable(text) ? text.trim() : ''))
        .filter(Boolean)
        .join('\n');
}

/**
 * Extracts readable text from .txt/.eml/.spc/.md/.csv directly, and from .pdf
 * natively (including FlateDecode streams). Uses pdftotext, pdftoppm and
 * tesseract from PATH for unreadable PDF text, scanned pages and photos.
 */
export async function extractTextFromFile(rawBytes: Buffer, filename: string, run: RunTool = runTool): Promise<string> {
    const ext = extname(filename).toLowerCase();
    if (ext === '.txt' || ext === '.eml' || ext === '.spc' || ext === '.md' || ext === '.csv') {
        return rawBytes.toString('utf8').replaceAll('\r\n', '\n').trim();
    }
    if (!['.pdf', '.png', '.jpg', '.jpeg', '.tif', '.tiff'].includes(ext)) return '';

    const workDir = mkdtempSync(join(tmpdir(), 'sg-extract-'));
    try {
        const filePath = join(workDir, `input${ext}`);
        writeFileSync(filePath, rawBytes);
        if (ext === '.pdf') return await readPdf(filePath, extractTextFromPdfBuffer(rawBytes), workDir, run);
        return await oneAtATime(() => ocrImage(filePath, 45_000, run));
    } finally {
        rmSync(workDir, { recursive: true, force: true });
    }
}

export function findEmbeddedQrBillPayload(text: string): string | null {
    const normalized = text.replaceAll('\r\n', '\n');
    const idx = normalized.indexOf('SPC\n0200\n');
    if (idx < 0) return null;
    const candidate = normalized.slice(idx).split('\nEPD')[0];
    return `${candidate}\nEPD`;
}
