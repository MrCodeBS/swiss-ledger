import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import { extractTextFromFile, findEmbeddedQrBillPayload } from './extractor.ts';

const run = promisify(execFile);

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg']);
/** A 48 megapixel phone photo still fits. A small file can claim far more. */
const MAX_PIXELS = 50_000_000;
const MAX_PDF_PAGES = 10;
/** Longest side of a rendered page, about 300 dpi for A4. */
const PAGE_PIXELS = 3500;
const PDF_TIME_LIMIT_MS = 20_000;

type Reader = typeof import('zxing-wasm/reader');
let reader: Promise<Reader | null> | undefined;

function loadReader(): Promise<Reader | null> {
    reader ??= (async () => {
        try {
            const zxing = await import('zxing-wasm/reader');
            // By default the library downloads this file from a CDN.
            const wasm = readFileSync(createRequire(import.meta.url).resolve('zxing-wasm/reader/zxing_reader.wasm'));
            await zxing.prepareZXingModule({
                overrides: { wasmBinary: new Uint8Array(wasm).buffer },
                fireImmediately: true,
            });
            return zxing;
        } catch {
            console.warn('QR codes in photos and PDFs are not read. Run "npm install" to turn this on.');
            return null;
        }
    })();
    return reader;
}

/** Start and size of the pixels in an uncompressed grey picture (PGM), as saved by pdftoppm. */
function readPgmHeader(image: Buffer): { start: number; width: number; height: number } | null {
    const header = /^P5\s+(\d+)\s+(\d+)\s+255\s/.exec(image.toString('latin1', 0, 64));
    return header && { start: header[0].length, width: Number(header[1]), height: Number(header[2]) };
}

function readPgm(image: Buffer): ImageData | null {
    const header = readPgmHeader(image);
    if (!header) return null;
    const { start, width, height } = header;
    if (image.length < start + width * height) return null;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
        const at = i * 4;
        data[at] = data[at + 1] = data[at + 2] = image[start + i];
        data[at + 3] = 255;
    }
    return { data, width, height, colorSpace: 'srgb' } as ImageData;
}

/** Width times height from the PNG, JPEG or PGM header, or null for anything else. */
export function countPixels(image: Buffer): number | null {
    const pgm = readPgmHeader(image);
    if (pgm) return pgm.width * pgm.height;
    if (image.length >= 24 && image.toString('latin1', 1, 4) === 'PNG') {
        return image.readUInt32BE(16) * image.readUInt32BE(20);
    }
    if (image.length < 4 || image.readUInt16BE(0) !== 0xffd8) return null;

    let at = 2;
    while (at + 9 <= image.length && image[at] === 0xff) {
        const marker = image[at + 1];
        if (marker === 0xff) {
            at += 1;
            continue;
        }
        // C0 to CF hold the size, except C4, C8 and CC.
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            return image.readUInt16BE(at + 5) * image.readUInt16BE(at + 7);
        }
        at += 2 + image.readUInt16BE(at + 2);
    }
    return null;
}

/** The first Swiss QR-bill in a PNG, JPEG or PGM. Other QR codes are ignored. */
export async function readQrBillFromImage(image: Buffer): Promise<string | null> {
    const pixels = countPixels(image);
    if (pixels === null || pixels > MAX_PIXELS) return null;

    const zxing = await loadReader();
    if (!zxing) return null;
    try {
        const codes = await zxing.readBarcodes(readPgm(image) ?? new Uint8Array(image), { formats: ['QRCode'], tryHarder: true });
        for (const code of codes) {
            // QR-bills are always UTF-8, but the code itself does not say so.
            const payload = findEmbeddedQrBillPayload(Buffer.from(code.bytes).toString('utf8'));
            if (payload) return payload;
        }
    } catch {
        // A damaged image is treated like one without a QR code.
    }
    return null;
}

async function readQrBillFromPdf(pdf: Buffer): Promise<string | null> {
    const workDir = mkdtempSync(join(tmpdir(), 'sg-qr-'));
    const deadline = Date.now() + PDF_TIME_LIMIT_MS;
    try {
        const pdfPath = join(workDir, 'input.pdf');
        writeFileSync(pdfPath, pdf);
        for (let page = 1; page <= MAX_PDF_PAGES; page += 1) {
            const timeout = deadline - Date.now();
            if (timeout <= 0) break;
            const target = join(workDir, `page-${page}`);
            await run(
                'pdftoppm',
                ['-f', `${page}`, '-l', `${page}`, '-singlefile', '-scale-to', `${PAGE_PIXELS}`, '-gray', pdfPath, target],
                { timeout },
            );
            const payload = await readQrBillFromImage(readFileSync(`${target}.pgm`));
            if (payload) return payload;
        }
    } catch {
        // No such page, no pdftoppm, or a PDF it cannot open.
    } finally {
        rmSync(workDir, { recursive: true, force: true });
    }
    return null;
}

/** The text of a document, followed by the content of its QR-bill if it has one. */
export async function readDocumentText(rawBytes: Buffer, filename: string): Promise<string> {
    const text = await extractTextFromFile(rawBytes, filename);
    if (findEmbeddedQrBillPayload(text)) return text;

    const ext = extname(filename).toLowerCase();
    let payload: string | null = null;
    if (IMAGE_EXTENSIONS.has(ext)) payload = await readQrBillFromImage(rawBytes);
    else if (ext === '.pdf') payload = await readQrBillFromPdf(rawBytes);
    return payload ? `${text}\n${payload}`.trim() : text;
}
