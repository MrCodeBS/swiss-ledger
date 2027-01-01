import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { formatStatementAsFixedWidthBatch } from '../cobol/batch-format.ts';
import { formatMinor, parseDecimalToMinor } from '../domain/money.ts';
import { normalizeIban } from '../domain/swiss-validators.ts';
import type { Currency, NormalizedTransaction, ParsedStatement } from '../domain/types.ts';
import { foldAscii } from './classification-rules.ts';
import { parseSwissQrBillPayload } from './qr-bill-parser.ts';

/**
 * COBOL counts bytes, so an umlaut in UTF-8 would shift every later field of a
 * fixed-width record. Text is therefore passed as plain ASCII.
 */
function toRecordText(value: string): string {
    return foldAscii(value).replace(/[^\x20-\x7e]/g, '?');
}

export const DOCREC_RECORD_LENGTH = 320;

export const DMS_DOC_TYPES = [
    'INVOICE',
    'RECEIPT',
    'BANK_STMT',
    'TAX',
    'CONTRACT',
    'LETTER',
    'INSURANCE',
    'UTILITIES',
    'HOUSING',
    'HEALTH',
    'EMPLOYMENT',
    'GOVERNMENT',
    'CERTIFICATE',
    'COMPANY',
] as const;

export type DmsDocType = (typeof DMS_DOC_TYPES)[number];
export type DmsDocStatus = 'A' | 'M' | 'U';
/** A detail the app could not find in the document. */
export type GuessedField = 'sender' | 'date';
export const BILL_STATUSES = ['OPEN', 'PAID', 'NOT_NEEDED', 'NOT_A_BILL'] as const;
export type BillStatus = (typeof BILL_STATUSES)[number];

export interface DmsDocument {
    asn: number;
    sha256: string;
    date: string;
    docType: DmsDocType;
    correspondent: string;
    currency: Currency;
    amountMinor: bigint;
    qrrReference: string | null;
    iban: string | null;
    tags: string[];
    storagePath: string;
    status: DmsDocStatus;
    sourceFile: string;
    excerpt?: string | null;
    /** Null for documents stored before the app kept track of this. */
    guessed?: GuessedField[] | null;
    /** What someone chose for a bill. Null leaves it to the app. */
    paymentStatus?: BillStatus | null;
    paidOn?: string | null;
    /** When the bill was last put into a payment file. */
    paymentFileOn?: string | null;
}

export interface DmsIngestResult {
    brand: 'SINGH GLOBAL';
    ingestedCount: number;
    duplicatesSkipped: number;
    lastAsn: number;
    catalog: DmsDocument[];
    engine: 'gnucobol' | 'ts-fallback';
}

export interface DmsSearchResult {
    brand: 'SINGH GLOBAL';
    query: string;
    matches: DmsDocument[];
    totalMinor: bigint;
    engine: 'gnucobol' | 'ts-fallback';
}

export interface DmsTransactionLink {
    asn: number;
    txRef: string;
    strategy: 'EXACT_QRR' | 'AMOUNT_DATE';
    confidence: string;
    document: DmsDocument;
    transaction: NormalizedTransaction;
}

export interface DmsMatchResult {
    brand: 'SINGH GLOBAL';
    links: DmsTransactionLink[];
    unmatchedDocs: DmsDocument[];
    engine: 'gnucobol' | 'ts-fallback';
}

function padRight(value: string, width: number): string {
    return value.slice(0, width).padEnd(width, ' ');
}

function formatImplied15(minor: bigint): string {
    const abs = minor < 0n ? -minor : minor;
    return abs.toString().padStart(15, '0').slice(-15);
}

function compactDate(isoDate: string): string {
    return isoDate.replaceAll('-', '').slice(0, 8).padEnd(8, '0');
}

function inferDateFromFilename(filename: string): string {
    const full = /(\d{4}-\d{2}-\d{2})/.exec(filename);
    if (full) {
        return full[1];
    }
    const month = /(\d{4}-\d{2})/.exec(filename);
    if (month) {
        return `${month[1]}-01`;
    }
    return '2026-11-01';
}

function parseDocType(raw: string | undefined, hasQrr: boolean): DmsDocType {
    const upper = (raw ?? '').trim().toUpperCase();
    if ((DMS_DOC_TYPES as readonly string[]).includes(upper)) {
        return upper as DmsDocType;
    }
    return hasQrr ? 'INVOICE' : 'RECEIPT';
}

function parseMetadataDoc(raw: string, fullPath: string, sha256: string): DmsDocument {
    const fields: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx > 0) {
            fields[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
    }

    const ccyRaw = (fields.currency ?? 'CHF').toUpperCase();
    const currency: Currency = ccyRaw === 'EUR' || ccyRaw === 'USD' ? ccyRaw : 'CHF';
    const amountMinor = fields.amount ? parseDecimalToMinor(fields.amount) : 0n;
    const qrrReference = fields.qrr ? fields.qrr.replace(/\s+/g, '') : null;
    const tags = (fields.tags ?? '')
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t.length > 0);

    return {
        asn: 0,
        sha256,
        date: fields.date ?? inferDateFromFilename(basename(fullPath)),
        docType: parseDocType(fields.type, Boolean(qrrReference)),
        correspondent: fields.correspondent ?? basename(fullPath),
        currency,
        amountMinor,
        qrrReference,
        iban: fields.iban ? normalizeIban(fields.iban) : null,
        tags,
        storagePath: '',
        status: 'A',
        sourceFile: fullPath,
    };
}

export function scanInboxDocuments(inboxDir: string): DmsDocument[] {
    if (!existsSync(inboxDir)) {
        return [];
    }

    const files = readdirSync(inboxDir)
        .filter((name) => name.toLowerCase().endsWith('.spc') || name.toLowerCase().endsWith('.txt'))
        .sort();

    const docs: DmsDocument[] = [];
    for (const filename of files) {
        const fullPath = join(inboxDir, filename);
        const raw = readFileSync(fullPath, 'utf8');
        const sha256 = createHash('sha256').update(raw).digest('hex');

        if (filename.toLowerCase().endsWith('.spc')) {
            const qr = parseSwissQrBillPayload(raw);
            docs.push({
                asn: 0,
                sha256,
                date: inferDateFromFilename(filename),
                docType: 'INVOICE',
                correspondent: qr.creditorName,
                currency: qr.currency,
                amountMinor: qr.amountMinor,
                qrrReference: qr.referenceType === 'QRR' ? qr.reference : null,
                iban: qr.iban,
                tags: ['qr-bill'],
                storagePath: '',
                status: 'A',
                sourceFile: fullPath,
            });
        } else {
            docs.push(parseMetadataDoc(raw, fullPath, sha256));
        }
    }

    return docs;
}

export function formatDocRecord(doc: DmsDocument): string {
    const asnStr = doc.asn.toString().padStart(6, '0').slice(-6);
    const tagsStr = doc.tags.join(',');
    const record =
        asnStr +
        padRight(doc.sha256, 64) +
        compactDate(doc.date) +
        padRight(doc.docType, 16) +
        padRight(toRecordText(doc.correspondent), 32) +
        padRight(doc.currency, 3) +
        formatImplied15(doc.amountMinor) +
        padRight(doc.qrrReference ?? '', 27) +
        padRight(doc.iban ?? '', 34) +
        padRight(toRecordText(tagsStr), 48) +
        padRight(doc.storagePath, 64) +
        doc.status +
        '  ';

    if (record.length !== DOCREC_RECORD_LENGTH) {
        throw new Error(`Invalid DOCREC length ${record.length} for ${doc.correspondent}`);
    }
    return record;
}

/**
 * Formats DMS documents into the fixed 320-byte layout defined in
 * services/cobol-ledger/copybooks/DOCREC.cpy.
 */
export function formatDocRecords(docs: readonly DmsDocument[]): string {
    if (docs.length === 0) {
        return '';
    }
    return `${docs.map(formatDocRecord).join('\n')}\n`;
}

function parseDocRecordLine(line: string): DmsDocument {
    const rawTags = line.slice(205, 253).trim();
    const rawDate = line.slice(70, 78).trim();
    const isoDate = rawDate.length === 8 ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}` : rawDate;
    const qrr = line.slice(144, 171).trim();
    const iban = line.slice(171, 205).trim();
    const statusRaw = line.slice(317, 318);
    const status: DmsDocStatus = statusRaw === 'M' || statusRaw === 'U' ? statusRaw : 'A';
    const ccyRaw = line.slice(126, 129).trim();
    const currency: Currency = ccyRaw === 'EUR' || ccyRaw === 'USD' ? ccyRaw : 'CHF';

    return {
        asn: Number(line.slice(0, 6)),
        sha256: line.slice(6, 70).trim(),
        date: isoDate,
        docType: parseDocType(line.slice(78, 94), qrr.length > 0),
        correspondent: line.slice(94, 126).trim(),
        currency,
        amountMinor: BigInt(line.slice(129, 144)),
        qrrReference: qrr.length > 0 ? qrr : null,
        iban: iban.length > 0 ? iban : null,
        tags: rawTags ? rawTags.split(',').map((t) => t.trim()).filter(Boolean) : [],
        storagePath: line.slice(253, 317).trim(),
        status,
        sourceFile: line.slice(253, 317).trim(),
    };
}

function resolveDmsBinary(): string | null {
    const dir = process.env.COBOL_BIN_DIR;
    if (!dir) {
        return null;
    }
    const candidate = join(dir, process.platform === 'win32' ? 'dms_catalog.exe' : 'dms_catalog');
    return existsSync(candidate) ? candidate : null;
}

function buildStoragePath(doc: DmsDocument, asn: number): string {
    const compact = compactDate(doc.date);
    const year = compact.slice(0, 4);
    const asnPadded = asn.toString().padStart(6, '0');
    return `${year}/${doc.docType}/${compact}_ASN${asnPadded}.pdf`;
}

export function ingestDmsWithCobol(
    incoming: readonly DmsDocument[],
    existingCatalog: readonly DmsDocument[] = [],
): DmsIngestResult {
    const bin = resolveDmsBinary();
    if (bin) {
        const workDir = mkdtempSync(join(tmpdir(), 'sg-dms-ingest-'));
        try {
            const inPath = join(workDir, 'in_docs.dat');
            const catPath = join(workDir, 'catalog.dat');
            const repPath = join(workDir, 'report.txt');

            writeFileSync(inPath, formatDocRecords(incoming), 'utf8');
            if (existingCatalog.length > 0) {
                writeFileSync(catPath, formatDocRecords(existingCatalog), 'utf8');
            }

            const res = spawnSync(bin, ['INGEST', inPath, catPath, repPath], { encoding: 'utf8' });
            if (res.error === undefined && existsSync(catPath) && existsSync(repPath)) {
                const catLines = readFileSync(catPath, 'utf8')
                    .replace(/\r?\n$/, '')
                    .split(/\r?\n/)
                    .filter((l) => l.trim().length > 0)
                    // LINE SEQUENTIAL output drops trailing spaces.
                    .map((l) => l.padEnd(DOCREC_RECORD_LENGTH, ' '));
                // Records hold ASCII only; restore the original spelling by hash.
                const originals = new Map([...incoming, ...existingCatalog].map((d) => [d.sha256, d]));
                const catalog = catLines.map((line) => {
                    const doc = parseDocRecordLine(line);
                    const original = originals.get(doc.sha256);
                    return original ? { ...doc, correspondent: original.correspondent, tags: [...original.tags] } : doc;
                });
                const kv = parseKv(readFileSync(repPath, 'utf8'));
                return {
                    brand: 'SINGH GLOBAL',
                    ingestedCount: Number(kv.INGESTED ?? 0),
                    duplicatesSkipped: Number(kv.DUPLICATES_SKIPPED ?? 0),
                    lastAsn: Number(kv.LAST_ASN ?? 0),
                    catalog,
                    engine: 'gnucobol',
                };
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    }

    const catalog = existingCatalog.map((d) => ({ ...d, tags: [...d.tags] }));
    const seenSha = new Set(catalog.map((d) => d.sha256));
    let maxAsn = catalog.reduce((max, d) => (d.asn > max ? d.asn : max), 0);
    let ingestedCount = 0;
    let duplicatesSkipped = 0;

    for (const doc of incoming) {
        if (seenSha.has(doc.sha256)) {
            duplicatesSkipped += 1;
            continue;
        }
        seenSha.add(doc.sha256);
        const asn = doc.asn > 0 ? doc.asn : maxAsn + 1;
        if (asn > maxAsn) {
            maxAsn = asn;
        }
        const storagePath = doc.storagePath || buildStoragePath(doc, asn);
        catalog.push({
            ...doc,
            asn,
            storagePath,
            status: doc.status || 'A',
        });
        ingestedCount += 1;
    }

    return {
        brand: 'SINGH GLOBAL',
        ingestedCount,
        duplicatesSkipped,
        lastAsn: maxAsn,
        catalog,
        engine: 'ts-fallback',
    };
}

export function searchDmsWithCobol(catalog: readonly DmsDocument[], query: string): DmsSearchResult {
    const trimmed = query.trim();
    const bin = resolveDmsBinary();
    if (bin) {
        const workDir = mkdtempSync(join(tmpdir(), 'sg-dms-search-'));
        try {
            const catPath = join(workDir, 'catalog.dat');
            const repPath = join(workDir, 'search.txt');
            writeFileSync(catPath, formatDocRecords(catalog), 'utf8');
            const res = spawnSync(bin, ['SEARCH', catPath, toRecordText(trimmed) || '*', repPath], { encoding: 'utf8' });
            if (res.error === undefined && existsSync(repPath)) {
                const text = readFileSync(repPath, 'utf8');
                const matchedAsns = new Set<number>();
                for (const line of text.split(/\r?\n/)) {
                    if (line.startsWith('DOC|')) {
                        matchedAsns.add(Number(line.split('|')[1]));
                    }
                }
                const kv = parseKv(text);
                const matches = catalog.filter((d) => matchedAsns.has(d.asn));
                return {
                    brand: 'SINGH GLOBAL',
                    query: trimmed || '*',
                    matches,
                    totalMinor: kv.TOTAL_AMOUNT ? parseDecimalToMinor(kv.TOTAL_AMOUNT) : 0n,
                    engine: 'gnucobol',
                };
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    }

    const qUpper = trimmed.toUpperCase();
    const matches =
        qUpper === '' || qUpper === '*'
            ? [...catalog]
            : catalog.filter((doc) => {
                  const haystack = [
                      doc.correspondent,
                      doc.docType,
                      doc.tags.join(','),
                      doc.qrrReference ?? '',
                      doc.iban ?? '',
                      compactDate(doc.date),
                      doc.date,
                  ]
                      .join(' ')
                      .toUpperCase();
                  return haystack.includes(qUpper);
              });

    let totalMinor = 0n;
    for (const doc of matches) {
        totalMinor += doc.amountMinor;
    }

    return {
        brand: 'SINGH GLOBAL',
        query: trimmed || '*',
        matches,
        totalMinor,
        engine: 'ts-fallback',
    };
}

function dayDiff(dateA: string, dateB: string): number {
    const msA = Date.parse(`${dateA}T00:00:00Z`);
    const msB = Date.parse(`${dateB}T00:00:00Z`);
    if (Number.isNaN(msA) || Number.isNaN(msB)) {
        return Number.POSITIVE_INFINITY;
    }
    return Math.abs(msA - msB) / 86_400_000;
}

export function matchDmsTransactionsWithCobol(
    catalog: readonly DmsDocument[],
    statements: readonly ParsedStatement[],
): DmsMatchResult {
    const allTxs = statements.flatMap((s) => s.transactions);
    const bin = resolveDmsBinary();
    if (bin && statements.length > 0) {
        const workDir = mkdtempSync(join(tmpdir(), 'sg-dms-match-'));
        try {
            const catPath = join(workDir, 'catalog.dat');
            const txPath = join(workDir, 'tx.dat');
            const repPath = join(workDir, 'match.txt');

            writeFileSync(catPath, formatDocRecords(catalog), 'utf8');
            const txBatch = statements.map((s) => formatStatementAsFixedWidthBatch(s)).join('');
            writeFileSync(txPath, txBatch, 'utf8');

            const res = spawnSync(bin, ['MATCH', catPath, txPath, repPath], { encoding: 'utf8' });
            if (res.error === undefined && existsSync(repPath)) {
                const links: DmsTransactionLink[] = [];
                const linkedAsns = new Set<number>();
                for (const line of readFileSync(repPath, 'utf8').split(/\r?\n/)) {
                    if (!line.startsWith('LINK|')) {
                        continue;
                    }
                    const parts = parsePipeFields(line.slice(5));
                    const asn = Number(parts.ASN);
                    const txRef = parts.TX;
                    const doc = catalog.find((d) => d.asn === asn);
                    const tx = allTxs.find((t) => t.acctSvcrRef === txRef);
                    if (doc && tx) {
                        linkedAsns.add(asn);
                        links.push({
                            asn,
                            txRef,
                            strategy: parts.STRATEGY === 'EXACT_QRR' ? 'EXACT_QRR' : 'AMOUNT_DATE',
                            confidence: parts.CONF ?? '0.850',
                            document: doc,
                            transaction: tx,
                        });
                    }
                }
                return {
                    brand: 'SINGH GLOBAL',
                    links,
                    unmatchedDocs: catalog.filter((d) => !linkedAsns.has(d.asn)),
                    engine: 'gnucobol',
                };
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    }

    const usedTxs = new Set<number>();
    const links: DmsTransactionLink[] = [];
    const unmatchedDocs: DmsDocument[] = [];

    for (const doc of catalog) {
        let bestIdx = -1;
        let strategy: 'EXACT_QRR' | 'AMOUNT_DATE' = 'AMOUNT_DATE';
        let confidence = '0.850';

        if (doc.qrrReference) {
            for (let i = 0; i < allTxs.length; i += 1) {
                if (usedTxs.has(i)) {
                    continue;
                }
                if (allTxs[i].qrReference === doc.qrrReference) {
                    bestIdx = i;
                    strategy = 'EXACT_QRR';
                    confidence = '1.000';
                    break;
                }
            }
        }

        if (bestIdx < 0) {
            let bestDelta = Number.POSITIVE_INFINITY;
            for (let i = 0; i < allTxs.length; i += 1) {
                if (usedTxs.has(i)) {
                    continue;
                }
                const tx = allTxs[i];
                if (tx.amountMinor !== doc.amountMinor || tx.currency !== doc.currency) {
                    continue;
                }
                const delta = dayDiff(doc.date, tx.bookingDate);
                if (delta <= 5 && delta < bestDelta) {
                    bestDelta = delta;
                    bestIdx = i;
                }
            }
        }

        if (bestIdx >= 0) {
            usedTxs.add(bestIdx);
            const tx = allTxs[bestIdx];
            links.push({
                asn: doc.asn,
                txRef: tx.acctSvcrRef,
                strategy,
                confidence,
                document: doc,
                transaction: tx,
            });
        } else {
            unmatchedDocs.push(doc);
        }
    }

    return {
        brand: 'SINGH GLOBAL',
        links,
        unmatchedDocs,
        engine: 'ts-fallback',
    };
}

function parseKv(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
        const idx = line.indexOf('=');
        if (idx > 0) {
            out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
        }
    }
    return out;
}

function parsePipeFields(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const part of text.split('|')) {
        const idx = part.indexOf('=');
        if (idx > 0) {
            out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
        }
    }
    return out;
}

export function formatSearchTotal(minor: bigint): string {
    return formatMinor(minor);
}
