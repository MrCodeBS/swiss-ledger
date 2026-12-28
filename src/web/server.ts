import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rollupStatementWithCobol } from '../cobol/client.ts';
import { parseCamt053Xml } from '../connectors/camt053-parser.ts';
import { type CompanyRegister, ZefixRegister } from '../connectors/zefix.ts';
import { createVaultRepository, rematchAllStoredDocuments, seedRepositoryFromFixtures } from '../db/factory.ts';
import type { DocumentSort, StoredInvoiceCheck, VaultRepository } from '../db/repository.ts';
import { buildSortedArchivePath, classifyAndExtractDocument, isValidIsoDate } from '../dms/classifier.ts';
import { readDocumentText } from '../dms/qr-image-reader.ts';
import { checkInvoiceDocument } from '../dms/invoice-check.ts';
import { DMS_DOC_TYPES, type DmsDocType, type DmsDocument } from '../dms/vault.ts';
import { formatMinor, formatSwissMinor, parseDecimalToMinor } from '../domain/money.ts';
import { buildTaxYearExport, listExportYears } from '../export/tax-year.ts';
import { normalizeIban } from '../domain/swiss-validators.ts';
import type { BankId, Currency } from '../domain/types.ts';
import { createAuth, isLoopbackHost } from './auth.ts';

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
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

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
            if (total > MAX_UPLOAD_BYTES) {
                reject(new Error('Upload exceeds 10 MB limit'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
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
    if (lower === 'zkb' || lower === 'ubs' || lower === 'postfinance' || lower === 'raiffeisen' || lower === 'valiant') {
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

function writeSortedArchiveCopy(vaultDir: string, storagePath: string, originalPath: string): void {
    if (!storagePath || !existsSync(originalPath)) return;
    const destPath = join(vaultDir, 'archive', storagePath);
    mkdirSync(dirname(destPath), { recursive: true });
    copyFileSync(originalPath, destPath);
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
            })();
        }
        return initPromise;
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
                const search = await repo.searchDocuments(q, { category, sort });
                const categoryCounts = await repo.listCategoryCounts();
                sendJson(res, 200, {
                    brand: 'SINGH GLOBAL',
                    query: q.trim() || '*',
                    category: category.toUpperCase(),
                    sort,
                    categoryCounts,
                    totalFormatted: formatMinor(search.totalMinor),
                    totalSwiss: formatSwissMinor(search.totalMinor),
                    documents: search.documents.map(serializeDocument),
                });
                return;
            }

            if (method === 'GET' && pathname === '/api/overview') {
                const accounts = await repo.listAccounts();
                const search = await repo.searchDocuments('*', { sort: 'newest' });
                const categoryCounts = await repo.listCategoryCounts();
                const links = await repo.listLinks();
                const triage = await repo.listInvoiceDecisions();

                let totalLiquidityMinor = 0n;
                for (const acct of accounts) {
                    totalLiquidityMinor += acct.closingBalanceMinor;
                }

                sendJson(res, 200, {
                    brand: 'SINGH GLOBAL',
                    signedIn: options.password !== undefined,
                    totalLiquiditySwiss: formatSwissMinor(totalLiquidityMinor),
                    exportYears: await listExportYears(repo),
                    categoryCounts,
                    accounts: accounts.map((a) => ({
                        bankId: a.bankId,
                        iban: a.iban,
                        currency: a.currency,
                        closingBalance: formatMinor(a.closingBalanceMinor),
                        closingBalanceSwiss: formatSwissMinor(a.closingBalanceMinor),
                        balanced: a.balanced,
                        txCount: a.txCount,
                    })),
                    dms: {
                        totalFormatted: formatMinor(search.totalMinor),
                        totalSwiss: formatSwissMinor(search.totalMinor),
                        documents: search.documents.map(serializeDocument),
                    },
                    matches: links,
                    triage: triage.map(serializeCheck),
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

            const patchDocMatch = /^\/api\/documents\/(\d+)$/.exec(pathname);
            if (method === 'PATCH' && patchDocMatch) {
                const asn = Number(patchDocMatch[1]);
                const existing = await repo.getDocumentByAsn(asn);
                if (!existing) {
                    sendJson(res, 404, { error: 'Document not found' });
                    return;
                }
                const body = await readJsonBody<{ docType?: string; correspondent?: string; tags?: string[] | string }>(req);
                const nextType = parseOptionalDocType(body.docType) ?? existing.docType;
                const nextSender = body.correspondent?.trim() || existing.correspondent;
                const nextTags = Array.isArray(body.tags)
                    ? body.tags.map((t) => t.trim()).filter(Boolean)
                    : typeof body.tags === 'string'
                      ? body.tags.split(',').map((t) => t.trim()).filter(Boolean)
                      : existing.tags;

                const newStoragePath = buildSortedArchivePath(
                    existing.date,
                    nextType,
                    nextSender,
                    existing.asn,
                    existing.storagePath || existing.sourceFile,
                );

                const oldArchive = join(vaultDir, 'archive', existing.storagePath);
                const newArchive = join(vaultDir, 'archive', newStoragePath);
                if (existing.storagePath !== newStoragePath && existsSync(oldArchive)) {
                    mkdirSync(dirname(newArchive), { recursive: true });
                    renameSync(oldArchive, newArchive);
                }

                const updated = await repo.updateDocumentMetadata(asn, {
                    docType: nextType,
                    correspondent: nextSender,
                    tags: nextTags,
                    storagePath: newStoragePath,
                });
                await repo.recordAudit({
                    actorType: 'user',
                    action: 'update_document_metadata',
                    entityType: 'document',
                    metadata: { asn, docType: nextType, correspondent: nextSender },
                });

                // Existing results are kept, so a manual decision is never overwritten.
                if (updated && nextType !== existing.docType) {
                    await checkStoredDocument(updated);
                }

                sendJson(res, 200, { document: updated ? serializeDocument(updated) : null });
                return;
            }

            if (method === 'POST' && pathname === '/api/upload/statement') {
                const body = await readJsonBody<{ bankId?: string; filename?: string; contentBase64?: string; xml?: string }>(req);
                const bankId = normalizeBankId(body.bankId ?? '');
                const safeName = basename(body.filename ?? `${bankId}-statement.xml`).replace(/[^A-Za-z0-9._-]/g, '_');
                const xml = body.xml ?? (body.contentBase64 ? Buffer.from(body.contentBase64, 'base64').toString('utf8') : '');
                if (!xml.trim()) {
                    sendJson(res, 400, { error: 'Missing XML statement content' });
                    return;
                }

                const originalsDir = join(vaultDir, 'originals');
                mkdirSync(originalsDir, { recursive: true });
                const shaPrefix = createHash('sha256').update(xml).digest('hex').slice(0, 12);
                const storedPath = join(originalsDir, `${shaPrefix}_${safeName}`);
                writeFileSync(storedPath, xml, 'utf8');

                const parsed = parseCamt053Xml(xml, bankId, storedPath);
                const rollup = rollupStatementWithCobol(parsed);
                const upsert = await repo.upsertStatement(parsed, rollup.balanced);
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
                    balanced: rollup.balanced,
                    insertedTransactions: upsert.insertedTransactions,
                });
                return;
            }

            if (method === 'POST' && pathname === '/api/upload/document') {
                const body = await readJsonBody<{
                    filename?: string;
                    contentBase64?: string;
                    docType?: string;
                    correspondent?: string;
                    date?: string;
                    currency?: string;
                    amount?: string;
                    tags?: string;
                    qrrReference?: string;
                    iban?: string;
                }>(req);

                const rawBytes = body.contentBase64 ? Buffer.from(body.contentBase64, 'base64') : null;
                if (!rawBytes || rawBytes.length === 0) {
                    sendJson(res, 400, { error: 'Missing document file content' });
                    return;
                }

                const safeName = basename(body.filename ?? 'upload.pdf').replace(/[^A-Za-z0-9._-]/g, '_');
                const sha256 = createHash('sha256').update(rawBytes).digest('hex');
                const extractedText = await readDocumentText(rawBytes, safeName);
                const classified = classifyAndExtractDocument({
                    filename: safeName,
                    text: extractedText,
                    rawBytes,
                });

                const manualTags = (body.tags ?? '')
                    .split(',')
                    .map((t) => t.trim())
                    .filter(Boolean);
                const mergedTags = Array.from(new Set([...classified.tags, ...manualTags]));

                const docType = parseOptionalDocType(body.docType) ?? classified.docType;
                const correspondent = body.correspondent?.trim() || classified.correspondent;
                const date = body.date?.trim() || classified.date;
                if (!isValidIsoDate(date)) {
                    sendJson(res, 400, { error: `Invalid document date: ${date}` });
                    return;
                }
                const currency = body.currency?.trim() ? normalizeCurrency(body.currency) : classified.currency;
                const amountMinor = body.amount?.trim() ? parseDecimalToMinor(body.amount) : classified.amountMinor;
                const qrrReference = body.qrrReference?.trim()
                    ? body.qrrReference.replace(/\s+/g, '')
                    : classified.qrrReference;
                const iban = body.iban?.trim() ? normalizeIban(body.iban) : classified.iban;

                // Store the file only once every field is valid, so a rejected
                // upload leaves nothing behind.
                const originalsDir = join(vaultDir, 'originals');
                mkdirSync(originalsDir, { recursive: true });
                const storedPath = join(originalsDir, `${sha256.slice(0, 12)}_${safeName}`);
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
                };

                const resInsert = await repo.insertDocuments([draftDoc]);
                let saved = resInsert.documents[0];

                if (resInsert.duplicatesSkipped === 0) {
                    const sortedPath = buildSortedArchivePath(
                        saved.date,
                        saved.docType,
                        saved.correspondent,
                        saved.asn,
                        safeName,
                    );
                    saved =
                        (await repo.updateDocumentMetadata(saved.asn, { storagePath: sortedPath })) ?? {
                            ...saved,
                            storagePath: sortedPath,
                        };
                    writeSortedArchiveCopy(vaultDir, sortedPath, storedPath);
                }

                const check =
                    resInsert.duplicatesSkipped === 0
                        ? await checkInvoiceDocument(repo, saved, extractedText, companyRegister, {
                              totalMinor: body.amount?.trim() ? amountMinor : undefined,
                              iban: body.iban?.trim() ? (iban ?? undefined) : undefined,
                          })
                        : null;

                await rematchAllStoredDocuments(repo);
                await repo.recordAudit({
                    actorType: 'user',
                    action: 'upload_document',
                    entityType: 'document',
                    metadata: {
                        asn: saved.asn,
                        sha256,
                        duplicate: resInsert.duplicatesSkipped > 0,
                        category: saved.docType,
                        correspondent: saved.correspondent,
                        archivePath: saved.storagePath,
                        invoiceDecision: check?.decision ?? null,
                        invoiceReason: check?.reason ?? null,
                    },
                });

                sendJson(res, resInsert.duplicatesSkipped > 0 ? 200 : 201, {
                    duplicate: resInsert.duplicatesSkipped > 0,
                    document: serializeDocument(saved),
                    invoiceCheck: check ? serializeCheck(check) : null,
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

            const triageMatch = /^\/api\/triage\/([A-Za-z0-9_-]+)$/.exec(pathname);
            if (method === 'POST' && triageMatch) {
                const invoiceId = triageMatch[1];
                const body = await readJsonBody<{ decision?: string }>(req);
                if (body.decision !== 'PAY' && body.decision !== 'NOT_PAY') {
                    sendJson(res, 400, { error: 'decision must be PAY or NOT_PAY' });
                    return;
                }

                const updated = await repo.updateInvoiceDecision(invoiceId, body.decision);
                if (!updated) {
                    sendJson(res, 404, { error: 'Invoice not found' });
                    return;
                }

                await repo.recordAudit({
                    actorType: 'user',
                    action: 'override_invoice_decision',
                    entityType: 'invoice_decision',
                    metadata: { invoiceId, decision: body.decision },
                });

                sendJson(res, 200, {
                    item: serializeCheck(updated),
                });
                return;
            }

            sendJson(res, 404, { error: 'Not found' });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Internal server error';
            sendJson(res, 400, { error: message });
        }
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
        companyRegister: process.env.ZEFIX_CHECK === 'off' ? undefined : new ZefixRegister(),
    });
    server.listen(port, host, () => {
        console.log(`Singh Global Finance & Documents listening at http://${host}:${port}`);
    });
}
