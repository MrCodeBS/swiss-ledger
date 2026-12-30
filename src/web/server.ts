import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type AuditEntry, checkpointOf, parseCheckpoint } from '../audit/audit-log.ts';
import { listBills } from '../bills/bills.ts';
import { isBackupDue, isSameDisk, readLastBackup, runBackup } from '../backup/backup.ts';
import { checkAuditLogWithCobol } from '../cobol/audit-check.ts';
import { openBillsWithCobol } from '../cobol/bills.ts';
import { rollupStatementWithCobol } from '../cobol/client.ts';
import { yearlyPremiumsWithCobol } from '../cobol/insurance.ts';
import { checkItemsWithCobol, matchDocumentsWithCobol } from '../cobol/policy.ts';
import { checkRetentionWithCobol } from '../cobol/retention.ts';
import { parseCamt053Xml, readStatementIban } from '../connectors/camt053-parser.ts';
import { parseRevolut, type RevolutFile } from '../connectors/revolut-parser.ts';
import { isFromPdf, parseUbsStatement, readUbsHeader } from '../connectors/ubs-pdf-parser.ts';
import { type CompanyRegister, ZefixRegister } from '../connectors/zefix.ts';
import { createVaultRepository, rematchAllStoredDocuments, seedRepositoryFromFixtures } from '../db/factory.ts';
import type { DocumentSort, StoredInvoiceCheck, VaultRepository } from '../db/repository.ts';
import { writeSortedArchiveCopy } from '../dms/archive-copy.ts';
import { buildSortedArchivePath, classifyAndExtractDocument, cleanFilenameStem, isValidIsoDate } from '../dms/classifier.ts';
import { readDocumentText } from '../dms/qr-image-reader.ts';
import { checkInvoiceDocument, currentInvoiceChecks, isFullyChecked } from '../dms/invoice-check.ts';
import { invoiceIdFor } from '../dms/invoice-extractor.ts';
import { createScanFolder, UnreadableScan } from '../dms/scan-folder.ts';
import { foldAscii } from '../dms/classification-rules.ts';
import { BILL_STATUSES, type BillStatus, DMS_DOC_TYPES, type DmsDocType, type DmsDocument, type GuessedField } from '../dms/vault.ts';
import { formatMinor, formatSwissMinor, parseDecimalToMinor } from '../domain/money.ts';
import { buildTaxYearExport, listExportYears } from '../export/tax-year.ts';
import { runningCosts } from '../running-costs/overview.ts';
import { spendingByMonth } from '../spending/months.ts';
import { BANK_NAMES, bankIn, listBanks } from '../domain/banks.ts';
import { localDate } from '../domain/local-date.ts';
import { bankFromIban } from '../domain/swiss-banks.ts';
import { isQrIban, isSwissIban, normalizeIban } from '../domain/swiss-validators.ts';
import type { BankId, Currency } from '../domain/types.ts';
import { healthItem, healthParts } from '../insurance/health-parts.ts';
import { completeEachOther, findOverlaps, groupByPerson, insuranceOverview, insuredPerson } from '../insurance/overview.ts';
import { type InsurancePolicy, itemsToText, parsePolicyForm, type PolicyForm } from '../insurance/policy.ts';
import { documentRole, hasPolicyTitle, type PolicySuggestion, readPolicies } from '../insurance/policy-reader.ts';
import { type PolicyKey, renewPolicy } from '../insurance/renewals.ts';
import { bankText, buildPaymentFile } from '../payments/pain001.ts';
import { planPayments } from '../payments/plan.ts';
import { createAuth, isLoopbackHost } from './auth.ts';

interface PaymentOrder {
    bills?: unknown;
    iban?: unknown;
    payer?: unknown;
    /** On the due dates, or as soon as possible. */
    when?: unknown;
    /** Bills that may go into a payment file a second time. */
    again?: unknown;
}

export interface SinghGlobalServerOptions {
    importsDir?: string;
    inboxDir?: string;
    vaultDir?: string;
    rootDir?: string;
    sqlitePath?: string;
    databaseUrl?: string;
    repo?: VaultRepository;
    seedFixtures?: boolean;
    /** Looks up vendors by UID. Without it, nothing leaves this computer. */
    companyRegister?: CompanyRegister;
    /** Required to use the app from other devices. */
    password?: string;
    /** New PDFs and images in this folder are imported by themselves. */
    scanDir?: string;
    /** A copy of everything is saved here every night. */
    backupDir?: string;
}

/** Values typed in by the user, which win over what was read from the file. */
interface DocumentFields {
    docType?: string;
    correspondent?: string;
    date?: string;
    currency?: string;
    amount?: string;
    tags?: string;
    qrrReference?: string;
    iban?: string;
}

interface NewDocument {
    rawBytes: Buffer;
    filename: string;
    text: string;
    fields: DocumentFields;
    source: 'upload' | 'scan';
}

function toSafeName(filename: string): string {
    return foldAscii(basename(filename)).replace(/[^A-Za-z0-9._-]/g, '_');
}

const AUDIT_PAGE_SIZE = 200;
const BACKUP_CHECK_MS = 10 * 60 * 1000;
const BACKUP_RETRY_MS = 60 * 60 * 1000;
const MB = 1024 * 1024;
const MAX_FILE_MB = 100;
/** Files inside JSON are Base64, which needs several times their size in memory. */
const MAX_JSON_FILE_MB = 25;
const MAX_JSON_BYTES = 35 * MB;

class FileTooLarge extends Error {
    constructor(limitMb: number) {
        super(`This file is larger than ${limitMb} MB`);
    }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
    });
    res.end(body);
}

function sendFile(res: ServerResponse, fullPath: string, contentType: string, inlineFilename?: string): void {
    const data = readFileSync(fullPath);
    const headers: Record<string, string> = { 'Content-Type': contentType };
    if (inlineFilename) {
        // A document must not stay readable in the browser after signing out.
        headers['Cache-Control'] = 'no-store';
        headers['Content-Disposition'] = `inline; filename="${inlineFilename}"`;
    }
    res.writeHead(200, headers);
    res.end(data);
}

function readJsonBody<T>(req: IncomingMessage): Promise<T> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        req.on('data', (chunk: Buffer) => {
            total += chunk.length;
            // Read to the end without keeping it, or the browser never sees the answer.
            if (total <= MAX_JSON_BYTES) chunks.push(chunk);
            else chunks.length = 0;
            if (total > 4 * MAX_JSON_BYTES) req.destroy();
        });
        req.on('end', () => {
            if (total > MAX_JSON_BYTES) {
                reject(new FileTooLarge(MAX_JSON_FILE_MB));
                return;
            }
            try {
                const raw = Buffer.concat(chunks).toString('utf8');
                resolve(JSON.parse(raw) as T);
            } catch {
                reject(new Error('Invalid JSON payload'));
            }
        });
        req.on('error', reject);
    });
}

/** Reads a file that was sent as it is, straight into one buffer. */
function readFileBody(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const max = MAX_FILE_MB * MB;
        const size = Number(req.headers['content-length']);
        if (!Number.isInteger(size)) {
            reject(new Error('The size of the file is missing'));
            return;
        }
        const file = Buffer.allocUnsafe(size <= max ? size : 0);
        let total = 0;
        req.on('data', (chunk: Buffer) => {
            // Read to the end without keeping it, or the browser never sees the answer.
            if (size <= max) chunk.copy(file, total);
            total += chunk.length;
            if (total > 4 * max) req.destroy();
        });
        req.on('end', () => {
            if (size > max) reject(new FileTooLarge(MAX_FILE_MB));
            else if (total !== size) reject(new Error('The file did not arrive completely'));
            else resolve(file);
        });
        req.on('error', reject);
    });
}

type UploadDetails = DocumentFields & { filename?: string };

/** The page sends the file itself and its details in a header; scripts can send both as JSON. */
async function readUpload(req: IncomingMessage): Promise<{ fields: UploadDetails; rawBytes: Buffer | null }> {
    if (req.headers['content-type'] === 'application/octet-stream') {
        const rawBytes = await readFileBody(req);
        let fields: unknown;
        try {
            fields = JSON.parse(decodeURIComponent(String(req.headers['x-document'])));
        } catch {
            fields = null;
        }
        if (typeof fields !== 'object' || fields === null) throw new Error('Invalid document details');
        return { fields, rawBytes };
    }
    const { contentBase64, ...fields } = await readJsonBody<UploadDetails & { contentBase64?: string }>(req);
    const rawBytes = contentBase64 ? Buffer.from(contentBase64, 'base64') : null;
    if (rawBytes && rawBytes.length > MAX_JSON_FILE_MB * MB) throw new FileTooLarge(MAX_JSON_FILE_MB);
    return { fields, rawBytes };
}

function contentTypeForFile(filename: string): string {
    const ext = extname(filename).toLowerCase();
    if (ext === '.pdf') return 'application/pdf';
    if (ext === '.png') return 'image/png';
    if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
    if (ext === '.xml') return 'application/xml; charset=utf-8';
    return 'text/plain; charset=utf-8';
}

function normalizeBankId(raw: string): BankId {
    const lower = raw.trim().toLowerCase();
    if (lower === 'zkb' || lower === 'ubs' || lower === 'postfinance' || lower === 'raiffeisen' || lower === 'valiant' || lower === 'revolut') {
        return lower;
    }
    throw new Error(`Unsupported Swiss bank id: ${raw}`);
}

function parseOptionalDocType(raw: string | undefined): DmsDocType | null {
    const upper = (raw ?? '').trim().toUpperCase();
    if (upper && (DMS_DOC_TYPES as readonly string[]).includes(upper)) {
        return upper as DmsDocType;
    }
    return null;
}

/** An empty choice leaves the status to the app. */
function parsePaymentStatus(raw: string | null): BillStatus | null {
    if (!raw) return null;
    const status = BILL_STATUSES.find((s) => s === raw);
    if (!status) throw new Error(`Unknown payment status: ${raw}`);
    return status;
}

function normalizeSort(raw: string | null): DocumentSort {
    if (raw === 'sender' || raw === 'category' || raw === 'amount' || raw === 'newest') {
        return raw;
    }
    return 'newest';
}

function normalizeCurrency(raw: string | undefined): Currency {
    const upper = (raw ?? 'CHF').trim().toUpperCase();
    if (upper === 'CHF' || upper === 'EUR' || upper === 'USD') {
        return upper;
    }
    throw new Error(`Unsupported currency: ${raw}`);
}

/** Deletes a file, but never one outside the archive, such as a read-only import folder. */
function removeInside(dir: string, file: string): void {
    if (resolve(file).startsWith(resolve(dir) + sep)) rmSync(file, { force: true });
}

export function createSinghGlobalServer(options: SinghGlobalServerOptions = {}): Server {
    const rootDir = options.rootDir ?? process.cwd();
    const sampleImportsDir = join(rootDir, 'fixtures', 'bank-imports');
    const importsDir = options.importsDir ?? process.env.BANK_IMPORTS_DIR ?? sampleImportsDir;
    // Invented invoices must never appear next to someone's real accounts.
    const usesSampleData = resolve(importsDir) === resolve(sampleImportsDir);
    const inboxDir = options.inboxDir ?? process.env.DMS_INBOX_DIR ?? join(rootDir, 'fixtures', 'dms-inbox');
    const vaultDir = options.vaultDir ?? process.env.DMS_VAULT_DIR ?? join(rootDir, 'vault');
    const companyRegister = options.companyRegister ?? null;
    const shouldSeed = options.seedFixtures ?? true;

    const ownsRepo = !options.repo;
    const repo =
        options.repo ??
        createVaultRepository({
            databaseUrl: options.databaseUrl,
            sqlitePath: options.sqlitePath,
        });

    async function checkStoredDocument(doc: DmsDocument): Promise<StoredInvoiceCheck | null> {
        if (!existsSync(doc.sourceFile)) return null;
        const text = await readDocumentText(readFileSync(doc.sourceFile), basename(doc.sourceFile));
        return checkInvoiceDocument(repo, doc, text, companyRegister);
    }

    /** A bank file lists all entries of a day, so those from a PDF for the same day are doubles. */
    async function dropDoubleEntries(iban: string): Promise<number> {
        const entries = (await repo.listTransactions()).filter((t) => t.accountIban === iban && t.bookingStatus === 'BOOKED');
        const fromBank = new Set(entries.filter((t) => !isFromPdf(t)).map((t) => t.bookingDate));
        const doubles = entries.filter((t) => isFromPdf(t) && fromBank.has(t.bookingDate));
        await repo.deleteTransactions(iban, doubles.map((t) => t.acctSvcrRef));
        return doubles.length;
    }

    /** Adds the account and the payments from a UBS statement in PDF form. Null for other documents. */
    async function importStatement(doc: DmsDocument, text: string) {
        const header = readUbsHeader(text);
        if (!header) return null;
        const parsed = parseUbsStatement(text, doc.sourceFile, doc.sha256);
        if (!parsed) return { bankId: 'ubs', iban: header.iban, read: false, isNew: false, insertedTransactions: 0 };
        const { duplicate, insertedTransactions } = await repo.upsertStatement(parsed, true);
        const added = insertedTransactions - (await dropDoubleEntries(header.iban));
        if (!duplicate) {
            await repo.recordAudit({
                actorType: 'worker',
                action: 'upload_statement',
                entityType: 'bank_statement',
                metadata: { asn: doc.asn, bankId: 'ubs', iban: header.iban, duplicate, inserted: added },
            });
        }
        return { bankId: 'ubs', iban: header.iban, read: true, isNew: !duplicate, insertedTransactions: added };
    }

    async function storeNow({ rawBytes, filename, text, fields, source }: NewDocument) {
        const sha256 = createHash('sha256').update(rawBytes).digest('hex');
        const classified = classifyAndExtractDocument({
            filename,
            text,
            rawBytes,
        });

        const manualTags = (fields.tags ?? '')
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean);
        const mergedTags = Array.from(new Set([...classified.tags, ...manualTags]));

        const docType = parseOptionalDocType(fields.docType) ?? classified.docType;
        const correspondent = fields.correspondent?.trim() || classified.correspondent;
        const date = fields.date?.trim() || classified.date;
        const currency = fields.currency?.trim() ? normalizeCurrency(fields.currency) : classified.currency;
        const amountMinor = fields.amount?.trim() ? parseDecimalToMinor(fields.amount) : classified.amountMinor;
        const qrrReference = fields.qrrReference?.trim()
            ? fields.qrrReference.replace(/\s+/g, '')
            : classified.qrrReference;
        const iban = fields.iban?.trim() ? normalizeIban(fields.iban) : classified.iban;

        // Store the file only once every field is valid, so a rejected
        // upload leaves nothing behind.
        const originalsDir = join(vaultDir, 'originals');
        mkdirSync(originalsDir, { recursive: true });
        const storedPath = join(originalsDir, `${sha256.slice(0, 12)}_${filename}`);
        writeFileSync(storedPath, rawBytes);

        const draftDoc: DmsDocument = {
            asn: 0,
            sha256,
            date,
            docType,
            correspondent,
            currency,
            amountMinor,
            qrrReference,
            iban,
            tags: mergedTags,
            storagePath: '',
            status: 'A',
            sourceFile: storedPath,
            excerpt: classified.excerpt,
            guessed: classified.guessed.filter((field) => !(field === 'sender' ? fields.correspondent : fields.date)?.trim()),
        };

        const resInsert = await repo.insertDocuments([draftDoc]);
        const duplicate = resInsert.duplicatesSkipped > 0;
        const restored = resInsert.restored.length > 0;
        let saved = resInsert.documents[0];

        if (!duplicate) {
            const sortedPath = buildSortedArchivePath(
                saved.date,
                saved.docType,
                saved.correspondent,
                saved.asn,
                filename,
            );
            saved =
                (await repo.updateDocumentMetadata(saved.asn, { storagePath: sortedPath })) ?? {
                    ...saved,
                    storagePath: sortedPath,
                };
            writeSortedArchiveCopy(vaultDir, sortedPath, storedPath);
            await repo.saveDocumentText(saved.asn, text);
        }

        const statement = await importStatement(saved, text);
        const check =
            !duplicate
                ? await checkInvoiceDocument(repo, saved, text, companyRegister, {
                      totalMinor: fields.amount?.trim() ? amountMinor : undefined,
                      iban: fields.iban?.trim() ? (iban ?? undefined) : undefined,
                  })
                : null;

        await rematchAllStoredDocuments(repo);
        await repo.recordAudit({
            actorType: source === 'scan' ? 'worker' : 'user',
            action: source === 'scan' ? 'scan_document' : 'upload_document',
            entityType: 'document',
            metadata: {
                asn: saved.asn,
                sha256,
                duplicate,
                ...(restored ? { restored } : {}),
                category: saved.docType,
                correspondent: saved.correspondent,
                archivePath: saved.storagePath,
                invoiceDecision: check?.decision ?? null,
                invoiceReason: check?.reason ?? null,
            },
        });
        return { saved, duplicate, restored, check, statement };
    }

    // One at a time, so a scan and an upload never get the same number, and
    // nothing is deleted while the same file is being uploaded again.
    let lastChange: Promise<unknown> = Promise.resolve();
    function inOrder<T>(change: () => Promise<T>): Promise<T> {
        const result = lastChange.then(change);
        lastChange = result.catch(() => {});
        return result;
    }
    const storeDocument = (document: NewDocument) => inOrder(() => storeNow(document));

    /** Reads the text of a stored document again. Details someone typed in stay as they are. */
    async function readAgain(asn: number): Promise<{ found: boolean; document: DmsDocument } | null> {
        const stored = await repo.getDocumentByAsn(asn);
        if (!stored || !existsSync(stored.sourceFile)) return null;
        const text = await readDocumentText(readFileSync(stored.sourceFile), basename(stored.sourceFile));
        return inOrder(async () => {
            const doc = await repo.getDocumentByAsn(asn);
            if (!doc) return null;
            const found = text.trim() !== '';
            let updated = doc;
            if (found) {
                const hadText = Boolean(await repo.getDocumentText(asn));
                await repo.saveDocumentText(asn, text);
                readInsuranceDocs.delete(asn);
                if (!hadText) updated = await sortAgain(doc, text);
                if (await importStatement(updated, text)) await rematchAllStoredDocuments(repo);
            }
            await repo.recordAudit({ actorType: 'user', action: 'read_document_again', entityType: 'document', metadata: { asn, correspondent: updated.correspondent, found } });
            return { found, document: updated };
        });
    }

    /** Replaces what was only a guess while the text was missing. */
    async function sortAgain(doc: DmsDocument, text: string): Promise<DmsDocument> {
        const filename = basename(doc.sourceFile).replace(`${doc.sha256.slice(0, 12)}_`, '');
        const rawBytes = Buffer.from(text);
        const read = classifyAndExtractDocument({ filename, text, rawBytes });
        const blind = classifyAndExtractDocument({ filename, text: '', rawBytes: Buffer.alloc(0) });
        const senderGuessed = doc.guessed?.includes('sender') ?? false;
        const dateGuessed = doc.guessed?.includes('date') ?? false;
        const docType = doc.docType === blind.docType ? read.docType : doc.docType;
        const correspondent = senderGuessed ? read.correspondent : doc.correspondent;
        const date = dateGuessed ? read.date : doc.date;
        const oldTags = new Set([...blind.tags, ...(dateGuessed ? [doc.date.slice(0, 4)] : [])]);
        const storagePath = buildSortedArchivePath(date, docType, correspondent, doc.asn, doc.storagePath || doc.sourceFile);
        moveArchiveCopy(doc.storagePath, storagePath);
        const updated = await repo.updateDocumentMetadata(doc.asn, {
            docType,
            correspondent,
            date,
            tags: Array.from(new Set([...doc.tags.filter((t) => !oldTags.has(t)), ...read.tags])),
            ...(doc.amountMinor === 0n && { amountMinor: read.amountMinor, currency: read.currency }),
            storagePath,
            guessed: read.guessed.filter((field) => doc.guessed?.includes(field)),
        });
        if (!updated) return doc;
        await checkInvoiceDocument(repo, updated, text, companyRegister);
        await repo.removeLinks(doc.asn);
        await rematchAllStoredDocuments(repo);
        return updated;
    }

    function moveArchiveCopy(from: string, to: string): void {
        const oldPath = join(vaultDir, 'archive', from);
        const newPath = join(vaultDir, 'archive', to);
        if (!from || from === to || !existsSync(oldPath)) return;
        mkdirSync(dirname(newPath), { recursive: true });
        renameSync(oldPath, newPath);
    }

    async function listTrash() {
        const trash = await repo.listTrash();
        const { keepUntil } = checkRetentionWithCobol(trash, localDate());
        return trash.map((doc) => ({ doc, keepUntil: keepUntil.get(doc.asn) ?? null }));
    }

    async function deleteForever(asn: number, early: boolean) {
        const item = (await listTrash()).find(({ doc }) => doc.asn === asn);
        if (!item) return { status: 404, body: { error: 'This document is not in the trash' } };
        const { doc, keepUntil } = item;
        if (keepUntil && !early) {
            const howLong = keepUntil === 'always' ? 'permanently' : `until ${keepUntil}`;
            return { status: 409, body: { error: `This document should be kept ${howLong}`, keepUntil } };
        }
        // Files first: if this fails, the document stays in the trash and can be deleted again.
        removeInside(join(vaultDir, 'originals'), doc.sourceFile);
        if (doc.storagePath) removeInside(join(vaultDir, 'archive'), join(vaultDir, 'archive', doc.storagePath));
        await repo.deleteTrashedDocument(asn);
        await repo.recordAudit({
            actorType: 'user',
            action: 'delete_document',
            entityType: 'document',
            metadata: { asn, correspondent: doc.correspondent, date: doc.date, sha256: doc.sha256, keepUntil, early: keepUntil !== null },
        });
        return { status: 200, body: { deleted: true } };
    }

    let closing = false;
    /** Makes documents searchable that were stored by an older version. */
    async function readMissingTexts(): Promise<void> {
        for (const doc of await repo.listDocumentsWithoutText()) {
            if (closing) return;
            const text = existsSync(doc.sourceFile)
                ? await readDocumentText(readFileSync(doc.sourceFile), basename(doc.sourceFile))
                : '';
            if (closing) return;
            await repo.saveDocumentText(doc.asn, text);
        }
    }

    /** Imports account statements that were archived before the app could read them. */
    async function importOldStatements(): Promise<void> {
        const typed = new Map<number, Set<string>>();
        for (const { action, details } of await repo.listAuditEntries()) {
            if (action !== 'update_document_metadata') continue;
            const { asn, changes } = JSON.parse(details) as { asn: number; changes?: Record<string, unknown> };
            typed.set(asn, new Set([...(typed.get(asn) ?? []), ...Object.keys(changes ?? {})]));
        }
        for (const { asn, text } of await documentsWithText()) {
            const header = readUbsHeader(text);
            if (!header) continue;
            await inOrder(async () => {
                const doc = closing ? null : await repo.getDocumentByAsn(asn);
                const result = doc && (await importStatement(doc, text));
                if (!doc || !result?.isNew) return;
                const fields = typed.get(asn);
                const date = fields?.has('date') ? doc.date : header.until;
                const storagePath = buildSortedArchivePath(date, doc.docType, doc.correspondent, asn, doc.storagePath || doc.sourceFile);
                moveArchiveCopy(doc.storagePath, storagePath);
                await repo.updateDocumentMetadata(asn, {
                    date,
                    storagePath,
                    ...(!fields?.has('amount') && { amountMinor: 0n, currency: header.currency }),
                });
                await repo.removeLinks(asn);
                await rematchAllStoredDocuments(repo);
            });
        }
    }

    /** Notes which details are guesses in documents that were uploaded to an older version. */
    async function markOldGuesses(): Promise<void> {
        const old = (await repo.searchDocuments('')).documents.filter((doc) => doc.guessed === null);
        if (old.length === 0) return;
        const edits = (await repo.listAuditEntries())
            .filter((e) => e.action === 'update_document_metadata')
            .map((e) => JSON.parse(e.details) as { asn: number; changes?: { date?: unknown; correspondent?: unknown } });
        const typedDates = new Set(edits.filter((e) => e.changes?.date).map((e) => e.asn));
        const typedSenders = new Set(edits.filter((e) => e.changes?.correspondent).map((e) => e.asn));
        for (const { asn, sha256, sourceFile } of old) {
            const text = (await repo.getDocumentText(asn)) ?? '';
            await inOrder(async () => {
                if (closing) return;
                const doc = await repo.getDocumentByAsn(asn);
                if (!doc || doc.guessed !== null) return;
                const guessed: GuessedField[] = [];
                const stored = basename(sourceFile);
                const prefix = `${sha256.slice(0, 12)}_`;
                if (stored.startsWith(prefix)) {
                    const filename = stored.slice(prefix.length);
                    const found = classifyAndExtractDocument({ filename, text, rawBytes: Buffer.from(text) });
                    const senderGuessed = found.guessed.includes('sender') || doc.correspondent === cleanFilenameStem(filename);
                    if (senderGuessed && !typedSenders.has(asn)) guessed.push('sender');
                    if (found.guessed.includes('date') && !typedDates.has(asn)) guessed.push('date');
                }
                await repo.updateDocumentMetadata(asn, { guessed });
            });
        }
    }

    async function savePolicy(id: string, form: PolicyForm, before: InsurancePolicy | null) {
        const policy = parsePolicyForm(id, form);
        if (before && form.items === undefined) policy.items = before.items;
        if (policy.docAsn !== null && !(await repo.getDocumentByAsn(policy.docAsn))) {
            throw new Error('Document not found');
        }
        await repo.savePolicy(policy);
        for (const asn of new Set([before?.docAsn, policy.docAsn])) {
            if (asn) await repo.savePolicyDocument(asn, id);
        }
        const changed = (Object.keys(policy) as Array<keyof InsurancePolicy>).filter((key) =>
            key === 'items' ? itemsToText(policy.items) !== itemsToText(before?.items ?? []) : policy[key] !== before?.[key],
        );
        if (!before || changed.length > 0) {
            await repo.recordAudit({
                actorType: 'user',
                action: before ? 'update_policy' : 'add_policy',
                entityType: 'insurance_policy',
                metadata: { id, insurer: policy.insurer, ...(before ? { changed } : {}) },
            });
        }
        return { policy: serializePolicy(policy) };
    }

    /** Removes the old policy after a change of insurer. Its documents move to the new one. */
    async function replacePolicy(old: InsurancePolicy, newId: string): Promise<void> {
        const linked = (await repo.listPolicyDocuments()).filter((l) => l.policyId === old.id).map((l) => l.asn);
        const newDoc = (await repo.listPolicies()).find((p) => p.id === newId)?.docAsn;
        for (const asn of new Set([...linked, ...(old.docAsn ? [old.docAsn] : [])])) {
            if (asn !== newDoc) await repo.savePolicyDocument(asn, newId);
        }
        await repo.deletePolicy(old.id);
        await repo.recordAudit({
            actorType: 'user',
            action: 'replace_policy',
            entityType: 'insurance_policy',
            metadata: { id: newId, replaced: old.id, insurer: old.insurer, policyNumber: old.policyNumber, endDate: old.endDate },
        });
    }

    // The text of a document never changes, so each one is read once.
    const readInsuranceDocs = new Map<number, { role: 'POLICY' | 'BILL' | 'OTHER'; titled: boolean; policies: PolicySuggestion[] }>();

    async function documentsWithText() {
        const { documents } = await repo.searchDocuments('');
        return Promise.all(documents.map(async (d) => ({ ...d, text: (await repo.getDocumentText(d.asn)) ?? '' })));
    }

    async function openBillsToPay() {
        const today = localDate();
        const documents = await documentsWithText();
        const bills = listBills({ documents, transactions: await repo.listTransactions(), links: await repo.listLinks(), today });
        const accounts = await repo.listAccounts();
        const held = new Set((await repo.listInvoiceDecisions()).filter((c) => c.decision === 'NOT_PAY').map((c) => c.invoiceId));
        return {
            today,
            bills,
            open: bills.filter((b) => b.status === 'OPEN' && !b.old),
            payFrom: accounts.filter((a) => isSwissIban(a.iban) && !isQrIban(a.iban)),
            planFrom: {
                documents,
                ownIbans: accounts.map((a) => a.iban),
                onHold: new Set(documents.map((d) => d.asn).filter((asn) => held.has(invoiceIdFor(asn)))),
                today,
            },
        };
    }

    async function makePaymentFile(order: PaymentOrder): Promise<{ status: number; body: object }> {
        const wrong = (error: string, status = 400) => ({ status, body: { error } });
        const chosen = Array.isArray(order.bills) ? order.bills : [];
        const payer = bankText(typeof order.payer === 'string' ? order.payer : '', 70);
        if (chosen.length === 0 || new Set(chosen).size !== chosen.length) return wrong('Choose the bills to pay');
        if (!payer) return wrong('Enter your name as the bank knows it');
        if (order.when !== 'DUE' && order.when !== 'NOW') return wrong('when must be DUE or NOW');

        const { today, open, payFrom, planFrom } = await openBillsToPay();
        const account = payFrom.find((a) => a.iban === order.iban);
        if (!account) return wrong('Choose the account to pay from');
        const bills = open.filter((b) => chosen.includes(b.asn));
        if (bills.length !== chosen.length) return wrong('One of these bills is no longer open. Reload the page.');
        const repeated = bills.find((b) => b.paymentFileOn && !(Array.isArray(order.again) && order.again.includes(b.asn)));
        if (repeated) return wrong(`The bill from ${repeated.correspondent} is already in a payment file. Reload the page.`, 409);

        const { payments, problems, check } = planPayments({ ...planFrom, bills, payNow: order.when === 'NOW' });
        const failed = bills.find((b) => problems.has(b.asn));
        if (failed) return wrong(`The bill from ${failed.correspondent} cannot be paid with a file`);

        const createdAt = new Date();
        const id = `SL-${today.replaceAll('-', '')}-${randomBytes(6).toString('hex').toUpperCase()}`;
        const xml = buildPaymentFile({ id, createdAt, payer, iban: account.iban, count: check.count, sumMinor: check.sumMinor, payments });
        const totals = check.totals.map((t) => ({ currency: t.currency, payments: t.payments, amountSwiss: formatSwissMinor(t.amountMinor) }));
        for (const { asn } of bills) await repo.updateDocumentMetadata(asn, { paymentFileOn: today });
        await repo.recordAudit({
            actorType: 'user',
            action: 'create_payment_file',
            entityType: 'workspace',
            metadata: { id, bills: bills.map((b) => b.asn), totals: totals.map((t) => `${t.currency} ${t.amountSwiss}`) },
        });
        return { status: 200, body: { filename: `payments-${today}.xml`, xml, payments: check.count, totals } };
    }

    async function readInsuranceDoc(asn: number) {
        const known = readInsuranceDocs.get(asn);
        if (known) return known;
        const text = await repo.getDocumentText(asn);
        if (!text) return null;
        const result = { role: documentRole(text), titled: hasPolicyTitle(text), policies: readPolicies(text) };
        readInsuranceDocs.set(asn, result);
        return result;
    }

    /** Policies and insurance bills nobody decided about yet, with the policy they seem to belong to. */
    async function suggestPolicies(
        policies: readonly InsurancePolicy[],
        documents: readonly DmsDocument[],
        links: ReadonlyArray<{ asn: number; policyId: string | null }>,
    ) {
        const linkedTo = new Map(links.map((l) => [l.asn, l.policyId]));
        const found: Array<{ role: 'POLICY' | 'BILL'; policy: InsurancePolicy; count: number; date: string }> = [];
        const dates = new Map(documents.map((d) => [d.asn, d.date]));
        for (const doc of documents) {
            const used = linkedTo.has(doc.asn) || policies.some((p) => p.docAsn === doc.asn);
            if (linkedTo.get(doc.asn) === null) continue;
            const result = await readInsuranceDoc(doc.asn);
            if (!result || result.role === 'OTHER') continue;
            if (doc.docType !== 'INSURANCE' && !(result.role === 'POLICY' && result.titled)) continue;
            const count = result.policies.length;
            if (used && count === 1) continue;
            const read = result.policies.map((p) => ({ ...p, id: '', docAsn: doc.asn, insurer: doc.correspondent }));
            for (const policy of read) {
                const saved = findSaved(policies, policy);
                if (saved && (saved.docAsn === doc.asn || linkedTo.get(doc.asn) === saved.id)) continue;
                found.push({ role: result.role, policy, count, date: doc.date });
            }
        }
        const { matches } = matchDocumentsWithCobol(policies.map(policyKey), found.map(({ role, policy }, i) => ({ ...policyKey(policy, i), role })));
        return found.map(({ role, policy, count, date }, i) => {
            const match = matches[i];
            const alike = match.policy === null ? null : policies[match.policy - 1];
            // Another person, or supplementary next to basic insurance, is no change of insurer.
            const isExtra = match.result === 'SWITCH' && alike !== null && (alike.docAsn === policy.docAsn || completeEachOther(alike, policy));
            const stored = isExtra ? null : alike;
            const matched = isExtra ? 'NEW' : match.result;
            // An older document cannot replace the policy that was saved from a newer one.
            const result = matched === 'SWITCH' && date < (dates.get(stored?.docAsn ?? 0) ?? '') ? 'EARLIER' : matched;
            return {
                asn: policy.docAsn,
                role,
                result,
                policies: count,
                person: insuredPerson(policy),
                policyId: stored?.id ?? null,
                policy: serializePolicy(policy),
                /** The stored policy with the changes from this document. */
                renewed: stored && role === 'POLICY' && result !== 'SWITCH' && result !== 'EARLIER' ? serializePolicy(renewPolicy(stored, policy)) : null,
                /** Other policies that already cover the same. */
                overlaps: role === 'POLICY' ? findOverlaps(policy, policies, localDate()).filter((o) => o.policyId !== stored?.id) : [],
            };
        });
    }

    let initPromise: Promise<void> | null = null;
    function ensureReady(): Promise<void> {
        if (!initPromise) {
            initPromise = (async () => {
                await repo.init();
                if (shouldSeed) {
                    const imported = await seedRepositoryFromFixtures(repo, importsDir, inboxDir, vaultDir, usesSampleData);
                    if (!usesSampleData) {
                        for (const doc of imported) await checkStoredDocument(doc);
                    }
                }
                // In the background: many scans can take minutes.
                void readMissingTexts()
                    .then(markOldGuesses)
                    .then(importOldStatements)
                    .catch((err) => {
                        if (!closing) console.warn('Some older documents were not read completely:', err);
                    });
            })();
        }
        return initPromise;
    }

    const scanFolder = options.scanDir
        ? createScanFolder({
              dir: options.scanDir,
              importScan: async (rawBytes, scanName) => {
                  await ensureReady();
                  const filename = toSafeName(scanName);
                  const text = await readDocumentText(rawBytes, filename);
                  if (!text) throw new UnreadableScan('no text or QR code found');
                  await storeDocument({ rawBytes, filename, text, fields: {}, source: 'scan' });
              },
              onFailed: (filename, reason) =>
                  repo.recordAudit({
                      actorType: 'worker',
                      action: 'scan_failed',
                      entityType: 'document',
                      metadata: { filename, reason },
                  }),
          })
        : null;

    const { backupDir } = options;
    let backupError: string | null = null;
    let backupRetryAt = 0;
    let runningBackup: Promise<void> | null = null;

    async function backUpNow(dir: string): Promise<void> {
        await ensureReady();
        try {
            // In order, so no document is deleted between the database and the files.
            const { newFiles } = await inOrder(() => runBackup({ repo, vaultDir, backupDir: dir }));
            backupError = null;
            await repo.recordAudit({ actorType: 'worker', action: 'backup_finished', entityType: 'workspace', metadata: { newFiles } });
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            backupRetryAt = Date.now() + BACKUP_RETRY_MS;
            console.error('Backup failed:', reason);
            // It is tried again every hour. The history needs each problem only once.
            if (reason !== backupError) {
                backupError = reason;
                await repo.recordAudit({ actorType: 'worker', action: 'backup_failed', entityType: 'workspace', metadata: { reason } });
            }
            throw err;
        }
    }

    function startBackup(dir: string): Promise<void> {
        runningBackup ??= backUpNow(dir).finally(() => {
            runningBackup = null;
        });
        return runningBackup;
    }

    function backupIfDue(): void {
        if (!backupDir || Date.now() < backupRetryAt || !isBackupDue(readLastBackup(backupDir)?.finishedAt ?? null, new Date())) return;
        // The failure is already logged and shown in the app.
        startBackup(backupDir).catch(() => {});
    }

    const auth = createAuth({
        password: options.password,
        loginPagePath: join(rootDir, 'public', 'login.html'),
        onEvent: async (action) => {
            await ensureReady();
            await repo.recordAudit({ actorType: 'user', action, entityType: 'session' });
        },
    });

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        try {
            const url = new URL(req.url ?? '/', 'http://127.0.0.1');
            const pathname = url.pathname;
            const method = req.method ?? 'GET';

            if (!(await auth.allow(req, res, pathname))) return;

            if (pathname === '/health') {
                sendJson(res, 200, { status: 'ok', brand: 'SINGH GLOBAL' });
                return;
            }
            if (pathname === '/' || pathname === '/index.html') {
                sendFile(res, join(rootDir, 'public', 'index.html'), 'text/html; charset=utf-8');
                return;
            }
            if (pathname === '/styles.css') {
                sendFile(res, join(rootDir, 'public', 'styles.css'), 'text/css; charset=utf-8');
                return;
            }
            if (pathname === '/assets/singh-global-logo.png') {
                sendFile(res, join(rootDir, 'assets', 'singh-global-logo.png'), 'image/png');
                return;
            }

            await ensureReady();

            if (method === 'GET' && pathname === '/api/dms/search') {
                const q = url.searchParams.get('q') ?? '*';
                const category = url.searchParams.get('category') ?? 'ALL';
                const sort = normalizeSort(url.searchParams.get('sort'));
                const onlyGuessed = url.searchParams.get('check') === 'yes';
                const search = await repo.searchDocuments(q, { category, sort, onlyGuessed });
                const categoryCounts = await repo.listCategoryCounts();
                const emptyTexts = await repo.listEmptyTexts();
                sendJson(res, 200, {
                    brand: 'SINGH GLOBAL',
                    query: q.trim() || '*',
                    category: category.toUpperCase(),
                    sort,
                    categoryCounts,
                    toCheck: (await repo.searchDocuments('', { onlyGuessed: true })).documents.length,
                    totalFormatted: formatMinor(search.totalMinor),
                    totalSwiss: formatSwissMinor(search.totalMinor),
                    documents: search.documents.map((d) => ({ ...serializeDocument(d), noText: emptyTexts.has(d.asn), snippet: search.snippets.get(d.asn) ?? null })),
                });
                return;
            }

            if (method === 'GET' && pathname === '/api/overview') {
                const accounts = await repo.listAccounts();
                const search = await repo.searchDocuments('*', { sort: 'newest' });
                const categoryCounts = await repo.listCategoryCounts();
                const emptyTexts = await repo.listEmptyTexts();
                const links = await repo.listLinks();
                const triage = currentInvoiceChecks(await repo.listInvoiceDecisions(), search.documents);

                const bankDocs = [];
                for (const { asn, docType, correspondent } of search.documents) {
                    const needsText = docType === 'BANK_STMT' && !bankIn(correspondent);
                    bankDocs.push({ asn, docType, correspondent, text: needsText ? ((await repo.getDocumentText(asn)) ?? '') : '' });
                }

                const balances = new Map<Currency, bigint>();
                for (const { currency, closingBalanceMinor } of accounts) balances.set(currency, (balances.get(currency) ?? 0n) + closingBalanceMinor);

                sendJson(res, 200, {
                    brand: 'SINGH GLOBAL',
                    signedIn: options.password !== undefined,
                    failedScans: scanFolder?.countFailed() ?? 0,
                    trashCount: (await repo.listTrash()).length,
                    backup: backupDir
                        ? { lastAt: readLastBackup(backupDir)?.finishedAt ?? null, error: backupError, sameDisk: isSameDisk(vaultDir, backupDir) }
                        : null,
                    totalLiquiditySwiss: formatSwissMinor(balances.get('CHF') ?? 0n),
                    otherBalances: Array.from(balances, ([currency, minor]) => ({ currency, amount: formatSwissMinor(minor) }))
                        .filter((b) => b.currency !== 'CHF')
                        .sort((a, b) => a.currency.localeCompare(b.currency)),
                    exportYears: await listExportYears(repo),
                    categoryCounts,
                    toCheck: search.documents.filter((d) => d.guessed?.length).length,
                    accounts: accounts.map((a) => ({
                        bankId: a.bankId,
                        iban: a.iban,
                        currency: a.currency,
                        closingBalance: formatMinor(a.closingBalanceMinor),
                        closingBalanceSwiss: formatSwissMinor(a.closingBalanceMinor),
                        balanced: a.balanced,
                        txCount: a.txCount,
                    })),
                    banks: listBanks(accounts, bankDocs),
                    dms: {
                        totalFormatted: formatMinor(search.totalMinor),
                        totalSwiss: formatSwissMinor(search.totalMinor),
                        documents: search.documents.map((d) => ({ ...serializeDocument(d), noText: emptyTexts.has(d.asn) })),
                    },
                    matches: links,
                    triage: triage.map((c) => ({ ...serializeCheck(c), sender: c.sender })),
                });
                return;
            }

            if (method === 'GET' && pathname === '/api/audit') {
                const noted = url.searchParams.get('checkpoint');
                const checkpoint = noted === null ? null : parseCheckpoint(noted);
                const log = await repo.listAuditEntries();
                const last = log.at(-1);
                sendJson(res, 200, {
                    total: log.length,
                    checkpoint: last ? checkpointOf(last) : null,
                    problems: checkAuditLogWithCobol(log, checkpoint).problems,
                    entries: log.slice(-AUDIT_PAGE_SIZE).reverse().map(serializeAuditEntry),
                });
                return;
            }

            const exportMatch = /^\/api\/export\/tax-year\/(\d{4})$/.exec(pathname);
            if (method === 'GET' && exportMatch) {
                const result = await buildTaxYearExport(repo, Number(exportMatch[1]));
                await repo.recordAudit({
                    actorType: 'user',
                    action: 'export_tax_year',
                    entityType: 'workspace',
                    metadata: { ...result.summary },
                });
                res.writeHead(200, {
                    'Content-Type': 'application/zip',
                    'Content-Disposition': `attachment; filename="${result.filename}"`,
                    'Content-Length': result.zip.length,
                    'Cache-Control': 'no-store',
                });
                res.end(result.zip);
                return;
            }

            const fileMatch = /^\/api\/documents\/(\d+)\/file$/.exec(pathname);
            if (method === 'GET' && fileMatch) {
                const asn = Number(fileMatch[1]);
                const doc = await repo.getDocumentByAsn(asn);
                if (!doc || !doc.sourceFile || !existsSync(doc.sourceFile)) {
                    sendJson(res, 404, { error: 'Document file not found' });
                    return;
                }
                const inlineName = basename(doc.sourceFile);
                sendFile(res, doc.sourceFile, contentTypeForFile(inlineName), inlineName);
                return;
            }

            const textMatch = /^\/api\/documents\/(\d+)\/text$/.exec(pathname);
            if (method === 'GET' && textMatch) {
                const asn = Number(textMatch[1]);
                const text = (await repo.getDocumentByAsn(asn)) ? await repo.getDocumentText(asn) : null;
                sendJson(res, text === null ? 404 : 200, text === null ? { error: 'This document has not been read yet' } : { text });
                return;
            }

            const readAgainMatch = /^\/api\/documents\/(\d{1,9})\/read-again$/.exec(pathname);
            if (method === 'POST' && readAgainMatch) {
                const result = await readAgain(Number(readAgainMatch[1]));
                sendJson(res, result ? 200 : 404, result ? { found: result.found, document: { ...serializeDocument(result.document), noText: !result.found } } : { error: 'Document not found' });
                return;
            }

            if (method === 'POST' && pathname === '/api/backup' && backupDir) {
                try {
                    await startBackup(backupDir);
                    sendJson(res, 200, { lastAt: readLastBackup(backupDir)?.finishedAt ?? null });
                } catch (err) {
                    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Backup failed' });
                }
                return;
            }

            if (method === 'GET' && pathname === '/api/trash') {
                sendJson(res, 200, {
                    documents: (await listTrash()).map(({ doc, keepUntil }) => ({ ...serializeDocument(doc), deletedAt: doc.deletedAt, keepUntil })),
                });
                return;
            }

            const trashMatch = /^\/api\/trash\/(\d{1,9})(\/restore)?$/.exec(pathname);
            if (trashMatch && method === 'POST' && trashMatch[2]) {
                const asn = Number(trashMatch[1]);
                const restored = await inOrder(async () => {
                    const doc = await repo.restoreDocument(asn);
                    if (!doc) return null;
                    await rematchAllStoredDocuments(repo);
                    await repo.recordAudit({ actorType: 'user', action: 'restore_document', entityType: 'document', metadata: { asn, correspondent: doc.correspondent } });
                    return doc;
                });
                sendJson(res, restored ? 200 : 404, restored ? { document: serializeDocument(restored) } : { error: 'This document is not in the trash' });
                return;
            }
            if (trashMatch && method === 'DELETE' && !trashMatch[2]) {
                const early = url.searchParams.get('early') === 'yes';
                const { status, body } = await inOrder(() => deleteForever(Number(trashMatch[1]), early));
                sendJson(res, status, body);
                return;
            }

            const patchDocMatch = /^\/api\/documents\/(\d+)$/.exec(pathname);
            if (method === 'DELETE' && patchDocMatch) {
                const asn = Number(patchDocMatch[1]);
                const trashed = await inOrder(async () => {
                    const doc = await repo.getDocumentByAsn(asn);
                    if (!doc || !(await repo.trashDocument(asn))) return false;
                    await repo.recordAudit({ actorType: 'user', action: 'trash_document', entityType: 'document', metadata: { asn, correspondent: doc.correspondent } });
                    return true;
                });
                sendJson(res, trashed ? 200 : 404, trashed ? { trashed } : { error: 'Document not found' });
                return;
            }
            if (method === 'PATCH' && patchDocMatch) {
                const asn = Number(patchDocMatch[1]);
                const existing = await repo.getDocumentByAsn(asn);
                if (!existing) {
                    sendJson(res, 404, { error: 'Document not found' });
                    return;
                }
                const body = await readJsonBody<{
                    docType?: string;
                    correspondent?: string;
                    date?: string;
                    currency?: string;
                    amount?: string;
                    tags?: string[] | string;
                    paymentStatus?: string | null;
                }>(req);
                const oldStatus = existing.paymentStatus ?? null;
                const nextStatus = body.paymentStatus === undefined ? oldStatus : parsePaymentStatus(body.paymentStatus);
                const nextDate = body.date?.trim() || existing.date;
                if (!isValidIsoDate(nextDate)) {
                    sendJson(res, 400, { error: `Invalid document date: ${nextDate}` });
                    return;
                }
                const nextCurrency = body.currency?.trim() ? normalizeCurrency(body.currency) : existing.currency;
                const nextAmount = body.amount?.trim() ? parseDecimalToMinor(body.amount) : existing.amountMinor;
                const paymentChanged =
                    nextDate !== existing.date || nextCurrency !== existing.currency || nextAmount !== existing.amountMinor;
                const nextType = parseOptionalDocType(body.docType) ?? existing.docType;
                const nextSender = body.correspondent?.trim() || existing.correspondent;
                const nextTags = Array.isArray(body.tags)
                    ? body.tags.map((t) => t.trim()).filter(Boolean)
                    : typeof body.tags === 'string'
                      ? body.tags.split(',').map((t) => t.trim()).filter(Boolean)
                      : existing.tags;

                const newStoragePath = buildSortedArchivePath(
                    nextDate,
                    nextType,
                    nextSender,
                    existing.asn,
                    existing.storagePath || existing.sourceFile,
                );

                moveArchiveCopy(existing.storagePath, newStoragePath);

                const updated = await repo.updateDocumentMetadata(asn, {
                    docType: nextType,
                    correspondent: nextSender,
                    date: nextDate,
                    currency: nextCurrency,
                    amountMinor: nextAmount,
                    tags: nextTags,
                    storagePath: newStoragePath,
                    // A detail counts as confirmed once someone has saved it.
                    guessed: existing.guessed?.filter((field) => !(field === 'sender' ? body.correspondent : body.date)?.trim()),
                    ...(nextStatus !== oldStatus && { paymentStatus: nextStatus, paidOn: nextStatus === 'PAID' ? localDate() : null }),
                });
                const changes: Record<string, [unknown, unknown]> = {};
                if (nextType !== existing.docType) changes.docType = [existing.docType, nextType];
                if (nextSender !== existing.correspondent) changes.correspondent = [existing.correspondent, nextSender];
                if (nextDate !== existing.date) changes.date = [existing.date, nextDate];
                if (nextCurrency !== existing.currency || nextAmount !== existing.amountMinor) {
                    changes.amount = [`${existing.currency} ${formatMinor(existing.amountMinor)}`, `${nextCurrency} ${formatMinor(nextAmount)}`];
                }
                if (nextTags.join() !== existing.tags.join()) changes.tags = [existing.tags, nextTags];
                if (nextStatus !== oldStatus) changes.payment = [oldStatus, nextStatus];
                if (Object.keys(changes).length > 0) {
                    await repo.recordAudit({
                        actorType: 'user',
                        action: 'update_document_metadata',
                        entityType: 'document',
                        metadata: { asn, changes },
                    });
                }

                // The old match may belong to the wrong amount or date.
                if (paymentChanged) {
                    await repo.removeLinks(asn);
                    await rematchAllStoredDocuments(repo);
                }

                // Existing results are kept, so a manual decision is never overwritten.
                if (updated && nextType !== existing.docType) {
                    await checkStoredDocument(updated);
                }

                sendJson(res, 200, { document: updated ? serializeDocument(updated) : null });
                return;
            }

            if (method === 'POST' && pathname === '/api/upload/statement') {
                const body = await readJsonBody<{ bankId?: string; filename?: string; contentBase64?: string; xml?: string }>(req);
                const file = Buffer.from(body.xml ?? body.contentBase64 ?? '', body.xml === undefined ? 'base64' : 'utf8');
                const xml = file.toString('utf8');
                if (!xml.trim()) {
                    sendJson(res, 400, { error: 'Missing statement content' });
                    return;
                }
                // Banks send XML. Anything else can only be the Excel or CSV file from Revolut.
                const isXml = /^\ufeff?\s*</.test(xml);
                const bankId = !isXml ? 'revolut' : body.bankId ? normalizeBankId(body.bankId) : bankFromIban(readStatementIban(xml));
                if (!bankId) {
                    sendJson(res, 400, { error: 'Bank not recognised. Use the Upload button and choose the bank.' });
                    return;
                }
                if (isXml && bankId === 'revolut') {
                    sendJson(res, 400, { error: 'Revolut statements are Excel or CSV files. Choose the bank this XML file is from.' });
                    return;
                }
                const safeName = toSafeName(body.filename ?? `${bankId}-statement.${isXml ? 'xml' : 'csv'}`);

                const originalsDir = join(vaultDir, 'originals');
                mkdirSync(originalsDir, { recursive: true });
                const shaPrefix = createHash('sha256').update(file).digest('hex').slice(0, 12);
                const storedPath = join(originalsDir, `${shaPrefix}_${safeName}`);
                const revolut: RevolutFile | null = isXml ? null : parseRevolut(file, storedPath);
                writeFileSync(storedPath, file);

                const parsed = revolut?.statement ?? parseCamt053Xml(xml, bankId, storedPath);
                const balanced = rollupStatementWithCobol(parsed).balanced && !revolut?.brokenOn;
                const upsert = await repo.upsertStatement(parsed, balanced);
                await dropDoubleEntries(parsed.accountIban);
                await rematchAllStoredDocuments(repo);
                await repo.recordAudit({
                    actorType: 'user',
                    action: 'upload_statement',
                    entityType: 'bank_statement',
                    metadata: { bankId, iban: parsed.accountIban, duplicate: upsert.duplicate, inserted: upsert.insertedTransactions },
                });

                sendJson(res, upsert.duplicate ? 200 : 201, {
                    duplicate: upsert.duplicate,
                    bankId,
                    iban: parsed.accountIban,
                    balanced,
                    insertedTransactions: upsert.insertedTransactions,
                    ...(revolut && { skipped: revolut.skipped }),
                    ...(revolut?.brokenOn && { brokenOn: revolut.brokenOn }),
                });
                return;
            }

            if (method === 'POST' && pathname === '/api/upload/document') {
                const { fields: body, rawBytes } = await readUpload(req);
                if (!rawBytes || rawBytes.length === 0) {
                    sendJson(res, 400, { error: 'Missing document file content' });
                    return;
                }

                const safeName = toSafeName(body.filename ?? 'upload.pdf');
                if (body.date?.trim() && !isValidIsoDate(body.date.trim())) {
                    sendJson(res, 400, { error: `Invalid document date: ${body.date.trim()}` });
                    return;
                }
                const text = await readDocumentText(rawBytes, safeName);
                const { saved, duplicate, restored, check, statement } = await storeDocument({
                    rawBytes,
                    filename: safeName,
                    text,
                    fields: body,
                    source: 'upload',
                });

                sendJson(res, duplicate ? 200 : 201, {
                    duplicate,
                    restored,
                    document: { ...serializeDocument(saved), noText: !text.trim() },
                    invoiceCheck: check ? serializeCheck(check) : null,
                    statement: statement && { bankId: statement.bankId, iban: statement.iban, read: statement.read, insertedTransactions: statement.insertedTransactions },
                    autoSorted: {
                        category: saved.docType,
                        correspondent: saved.correspondent,
                        date: saved.date,
                        tags: saved.tags,
                        archivePath: saved.storagePath,
                    },
                });
                return;
            }

            if (method === 'GET' && pathname === '/api/running-costs') {
                const { items, totals } = runningCosts({
                    transactions: await repo.listTransactions(),
                    ownIbans: (await repo.listAccounts()).map((a) => a.iban),
                    policies: await repo.listPolicies(),
                    documents: await documentsWithText(),
                    today: localDate(),
                });
                sendJson(res, 200, {
                    items: items.map(({ amountMinor, yearlyMinor, ...item }) => ({ ...item, amountSwiss: formatSwissMinor(amountMinor), yearlySwiss: formatSwissMinor(yearlyMinor) })),
                    totals: totals.map((t) => ({ currency: t.currency, monthlySwiss: formatSwissMinor(t.monthlyMinor), yearlySwiss: formatSwissMinor(t.yearlyMinor) })),
                });
                return;
            }

            if (method === 'GET' && pathname === '/api/bills') {
                const { today, bills, open, payFrom, planFrom } = await openBillsToPay();
                const { daysLeft, totals } = openBillsWithCobol(open.map((b) => ({ no: b.asn, currency: b.currency, amountMinor: b.amountMinor, dueDate: b.dueDate })), today);
                const { problems, payer } = planPayments({ ...planFrom, bills: open });
                sendJson(res, 200, {
                    bills: bills.map(({ amountMinor, ...bill }) => ({ ...bill, amountSwiss: formatSwissMinor(amountMinor), daysLeft: daysLeft.get(bill.asn) ?? null, problem: problems.get(bill.asn) ?? null })),
                    payFrom: payFrom.map((a) => ({ iban: a.iban, bank: BANK_NAMES[a.bankId], currency: a.currency })),
                    payer,
                    totals: totals.map((t) => ({ currency: t.currency, bills: t.bills, amountSwiss: formatSwissMinor(t.amountMinor), overdue: t.overdue, overdueSwiss: formatSwissMinor(t.overdueMinor) })),
                });
                return;
            }

            if (method === 'POST' && pathname === '/api/payment-file') {
                const order = await readJsonBody<PaymentOrder>(req);
                // In turn, so two windows cannot pay the same bill twice.
                const { status, body } = await inOrder(() => makePaymentFile(order));
                sendJson(res, status, body);
                return;
            }

            if (method === 'GET' && pathname === '/api/spending') {
                const months = spendingByMonth(await repo.listTransactions(), (await repo.listAccounts()).map((a) => a.iban), await documentsWithText());
                sendJson(res, 200, {
                    months: months.map((m) => ({
                        currency: m.currency,
                        month: m.month,
                        inSwiss: formatSwissMinor(m.inMinor),
                        outSwiss: formatSwissMinor(m.outMinor),
                        transfers: m.transfers,
                        cardBills: m.cardBills,
                        categories: m.categories.map((c) => ({
                            category: c.category,
                            entries: c.entries,
                            amount: formatMinor(c.outMinor),
                            amountSwiss: formatSwissMinor(c.outMinor),
                            average: c.averageMinor === null ? null : formatMinor(c.averageMinor),
                            averageSwiss: c.averageMinor === null ? null : formatSwissMinor(c.averageMinor),
                            payments: c.payments.map((p) => ({ date: p.date, name: p.name, card: p.card, amountSwiss: formatSwissMinor(p.amountMinor) })),
                        })),
                    })),
                });
                return;
            }

            if (method === 'GET' && pathname === '/api/insurance') {
                const policies = await repo.listPolicies();
                const { documents } = await repo.searchDocuments('');
                const archived = new Set(documents.map((d) => d.asn));
                const links = await repo.listPolicyDocuments();
                const yearly = (list: readonly InsurancePolicy[]) =>
                    yearlyPremiumsWithCobol(list).totals.map((t) => ({ currency: t.currency, amountSwiss: formatSwissMinor(t.amountMinor) }));
                sendJson(res, 200, {
                    policies: policies.map((p) => ({
                        ...serializePolicy(p),
                        otherDocs: links.filter((l) => l.policyId === p.id && l.asn !== p.docAsn && archived.has(l.asn)).map((l) => l.asn),
                    })),
                    suggestions: await suggestPolicies(policies, documents, links),
                    overview: insuranceOverview(policies, localDate()),
                    yearly: yearly(policies),
                    people: groupByPerson(policies).map((g) => ({
                        person: g.person,
                        policies: g.policies.map((p) => p.id),
                        yearly: yearly(g.policies),
                        overview: insuranceOverview(g.policies, localDate()),
                    })),
                });
                return;
            }

            if (method === 'POST' && pathname === '/api/insurance') {
                const form = await readJsonBody<PolicyForm>(req);
                const old = form.replaces ? (await repo.listPolicies()).find((p) => p.id === form.replaces) : null;
                if (old === undefined) {
                    sendJson(res, 400, { error: 'The policy to replace was not found' });
                    return;
                }
                const saved = await savePolicy(randomUUID(), form, null);
                if (old) await replacePolicy(old, saved.policy.id);
                sendJson(res, 201, saved);
                return;
            }

            // Values read from a document fill in the form. Only the user saves them.
            const suggestionMatch = /^\/api\/insurance\/suggestion\/(\d{1,9})$/.exec(pathname);
            if (method === 'GET' && suggestionMatch) {
                const doc = await repo.getDocumentByAsn(Number(suggestionMatch[1]));
                if (!doc || !existsSync(doc.sourceFile)) {
                    sendJson(res, 404, { error: 'Document file not found' });
                    return;
                }
                const text = await readDocumentText(readFileSync(doc.sourceFile), basename(doc.sourceFile));
                const read = readPolicies(text).map((p) => ({ ...p, id: '', docAsn: doc.asn, insurer: doc.correspondent }));
                const policies = await repo.listPolicies();
                // The policy that is being edited, or else the first one that is not saved yet.
                const edited = policies.find((p) => p.id === url.searchParams.get('policy'));
                const suggestion = (edited && read.find((p) => findSaved([edited], p))) ?? read.find((p) => !findSaved(policies, p)) ?? read[0];
                sendJson(res, 200, { suggestion: serializePolicy(suggestion), policies: read.length, person: insuredPerson(suggestion) });
                return;
            }

            const policyDocMatch = /^\/api\/insurance\/documents\/(\d{1,9})$/.exec(pathname);
            if (method === 'POST' && policyDocMatch) {
                const asn = Number(policyDocMatch[1]);
                const { policyId } = await readJsonBody<{ policyId?: unknown }>(req);
                if (!(await repo.getDocumentByAsn(asn))) {
                    sendJson(res, 404, { error: 'Document not found' });
                    return;
                }
                const policy = (await repo.listPolicies()).find((p) => p.id === policyId);
                if (policyId !== null && !policy) {
                    sendJson(res, 400, { error: 'Policy not found' });
                    return;
                }
                await repo.savePolicyDocument(asn, policy?.id ?? null);
                await repo.recordAudit({
                    actorType: 'user',
                    action: policy ? 'link_policy_document' : 'dismiss_policy_document',
                    entityType: 'insurance_policy',
                    metadata: { asn, ...(policy ? { id: policy.id, insurer: policy.insurer } : {}) },
                });
                sendJson(res, 200, { asn, policyId: policy?.id ?? null });
                return;
            }

            const policyMatch = /^\/api\/insurance\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(pathname);
            if (policyMatch && (method === 'PUT' || method === 'DELETE')) {
                const id = policyMatch[1];
                const policy = (await repo.listPolicies()).find((p) => p.id === id);
                if (!policy) {
                    sendJson(res, 404, { error: 'Policy not found' });
                    return;
                }
                if (method === 'PUT') {
                    sendJson(res, 200, await savePolicy(id, await readJsonBody<PolicyForm>(req), policy));
                    return;
                }
                if (policy.docAsn !== null) await repo.savePolicyDocument(policy.docAsn, id);
                await repo.deletePolicy(id);
                await repo.recordAudit({ actorType: 'user', action: 'delete_policy', entityType: 'insurance_policy', metadata: { id, insurer: policy.insurer } });
                sendJson(res, 200, { deleted: true });
                return;
            }

            const triageMatch = /^\/api\/triage\/([A-Za-z0-9_-]+)$/.exec(pathname);
            if (method === 'POST' && triageMatch) {
                const invoiceId = triageMatch[1];
                const body = await readJsonBody<{ decision?: string }>(req);
                if (body.decision !== 'PAY' && body.decision !== 'NOT_PAY') {
                    sendJson(res, 400, { error: 'decision must be PAY or NOT_PAY' });
                    return;
                }

                const before = (await repo.listInvoiceDecisions()).find((c) => c.invoiceId === invoiceId);
                const updated = before ? await repo.updateInvoiceDecision(invoiceId, body.decision) : null;
                if (!updated) {
                    sendJson(res, 404, { error: 'Invoice not found' });
                    return;
                }

                await repo.recordAudit({
                    actorType: 'user',
                    action: 'override_invoice_decision',
                    entityType: 'invoice_decision',
                    metadata: { invoiceId, from: before?.decision, to: body.decision },
                });

                sendJson(res, 200, {
                    item: serializeCheck(updated),
                });
                return;
            }

            sendJson(res, 404, { error: 'Not found' });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Internal server error';
            sendJson(res, err instanceof FileTooLarge ? 413 : 400, { error: message });
        }
    });

    if (scanFolder) {
        server.on('listening', () => scanFolder.start());
        server.on('close', () => scanFolder.stop());
    }
    if (backupDir) {
        let timer: NodeJS.Timeout | undefined;
        server.on('listening', () => {
            backupIfDue();
            timer = setInterval(backupIfDue, BACKUP_CHECK_MS);
        });
        server.on('close', () => clearInterval(timer));
    }
    server.on('close', () => {
        closing = true;
    });
    if (ownsRepo) {
        server.on('close', () => {
            void repo.close();
        });
    }

    return server;
}

function serializeCheck(c: StoredInvoiceCheck) {
    return {
        invoiceId: c.invoiceId,
        decision: c.decision,
        reason: c.reason,
        rereadRequired: c.rereadRequired,
        unchecked: c.unchecked,
        registerStatus: c.registerStatus,
        registerName: c.registerName,
        complete: isFullyChecked(c),
    };
}

function serializeAuditEntry({ hash: _hash, details, ...entry }: AuditEntry) {
    let parsed: unknown;
    try {
        parsed = JSON.parse(details);
    } catch {
        // Someone altered the entry. Show what is left of it.
        parsed = { text: details };
    }
    return { ...entry, details: parsed };
}

/** What policies are compared by. Spelling and separators differ between documents. */
function policyKey(p: InsurancePolicy, index: number): PolicyKey {
    const plain = (text: string) => text.normalize('NFD').toUpperCase().replace(/[^A-Z0-9 ]/g, '').replace(/ +/g, ' ').trim();
    const number = plain(p.policyNumber ?? '').replaceAll(' ', '');
    return {
        no: index + 1,
        number: number.length >= 5 ? number.slice(0, 40) : '',
        insurer: plain(p.insurer).slice(0, 80).trim(),
        kind: p.kind,
        endDate: p.endDate ?? '',
    };
}

/** The stored policy with the same number. */
function findSaved(policies: readonly InsurancePolicy[], policy: InsurancePolicy): InsurancePolicy | undefined {
    const { number } = policyKey(policy, 0);
    return number === '' ? undefined : policies.find((p) => policyKey(p, 0).number === number);
}

function serializePolicy(p: InsurancePolicy) {
    const { deductibleMinor, premiumMinor, items, ...rest } = p;
    const { toCheck } = checkItemsWithCobol(items);
    return {
        ...rest,
        person: insuredPerson(p),
        health: p.kind === 'HEALTH' ? healthParts(p) : null,
        items: items.map((item, i) => ({
            ...(p.kind === 'HEALTH' && healthItem(item, p.coverage)),
            name: item.name,
            covered: item.covered,
            limit: item.limitMinor === null ? null : formatMinor(item.limitMinor),
            limitSwiss: item.limitMinor === null ? null : formatSwissMinor(item.limitMinor),
            deductible: item.deductibleMinor === null ? null : formatMinor(item.deductibleMinor),
            deductibleSwiss: item.deductibleMinor === null ? null : formatSwissMinor(item.deductibleMinor),
            toCheck: toCheck[i],
        })),
        deductible: deductibleMinor === null ? null : formatMinor(deductibleMinor),
        deductibleSwiss: deductibleMinor === null ? null : formatSwissMinor(deductibleMinor),
        premium: premiumMinor === null ? null : formatMinor(premiumMinor),
        premiumSwiss: premiumMinor === null ? null : formatSwissMinor(premiumMinor),
    };
}

function serializeDocument(d: DmsDocument) {
    return {
        asn: d.asn,
        date: d.date,
        docType: d.docType,
        correspondent: d.correspondent,
        currency: d.currency,
        amountFormatted: formatMinor(d.amountMinor),
        amountSwiss: formatSwissMinor(d.amountMinor),
        qrrReference: d.qrrReference,
        iban: d.iban,
        tags: d.tags,
        storagePath: d.storagePath,
        excerpt: d.excerpt ?? null,
        guessed: d.guessed ?? [],
        paymentStatus: d.paymentStatus ?? null,
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const port = Number(process.env.PORT ?? 3000);
    const host = process.env.HOST ?? '127.0.0.1';
    const password = process.env.APP_PASSWORD || undefined;
    if (!password && !isLoopbackHost(host)) {
        console.error(`Not started: HOST=${host} makes the app reachable from other devices, so set APP_PASSWORD first.`);
        process.exit(1);
    }
    const server = createSinghGlobalServer({
        password,
        scanDir: process.env.SCAN_DIR || undefined,
        backupDir: process.env.BACKUP_DIR || undefined,
        companyRegister: process.env.ZEFIX_CHECK === 'off' ? undefined : new ZefixRegister(),
    });
    server.listen(port, host, () => {
        console.log(`Singh Global Finance & Documents listening at http://${host}:${port}`);
    });
}
