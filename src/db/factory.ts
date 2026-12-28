import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { rollupStatementWithCobol } from '../cobol/client.ts';
import { triageInvoicesWithCobol } from '../cobol/invoice-format.ts';
import { ingestAllBankFolders } from '../connectors/camt053-folder.ts';
import { type DmsDocument, matchDmsTransactionsWithCobol, scanInboxDocuments } from '../dms/vault.ts';
import type { ExtractedInvoice } from '../domain/invoice-triage.ts';
import type { ParsedStatement } from '../domain/types.ts';
import { PostgresVaultRepository } from './postgres-repository.ts';
import type { VaultRepository } from './repository.ts';
import { SqliteVaultRepository } from './sqlite-repository.ts';

export const SEED_TRIAGE_INVOICES: ExtractedInvoice[] = [
    {
        id: 'INV-001',
        invoiceNumber: 'EWZ-2026-1104',
        vendorUid: 'CHE-105.805.649',
        iban: 'CH4431999123000889012',
        currency: 'CHF',
        subtotalMinor: 31711n,
        vatMinor: 2569n,
        totalMinor: 34280n,
        issueDate: '2026-10-20',
        dueDate: '2026-11-19',
        hasQr: true,
        qrIban: 'CH4431999123000889012',
        qrTotalMinor: 34280n,
        qrrReference: '210000000003139471430009017',
    },
    {
        id: 'INV-002',
        invoiceNumber: 'RE-2026-002',
        vendorUid: 'CHE-105.805.649',
        iban: 'CH4531999123000889012',
        currency: 'CHF',
        subtotalMinor: 10000n,
        vatMinor: 810n,
        totalMinor: 10810n,
        issueDate: '2026-11-01',
        dueDate: '2026-11-30',
        hasQr: false,
        qrIban: null,
        qrTotalMinor: null,
        qrrReference: null,
    },
    {
        id: 'INV-004',
        invoiceNumber: 'RE-2026-004',
        vendorUid: 'CHE-105.805.649',
        iban: 'CH9300762011623852957',
        currency: 'CHF',
        subtotalMinor: 10000n,
        vatMinor: 810n,
        totalMinor: 10910n,
        issueDate: '2026-11-01',
        dueDate: '2026-11-30',
        hasQr: false,
        qrIban: null,
        qrTotalMinor: null,
        qrrReference: null,
    },
];

export interface CreateRepositoryOptions {
    databaseUrl?: string;
    sqlitePath?: string;
}

export function createVaultRepository(options: CreateRepositoryOptions = {}): VaultRepository {
    const dbUrl = options.databaseUrl ?? process.env.DATABASE_URL;
    if (dbUrl && (dbUrl.startsWith('postgres://') || dbUrl.startsWith('postgresql://'))) {
        return new PostgresVaultRepository(dbUrl);
    }
    const sqlitePath = options.sqlitePath ?? process.env.SQLITE_PATH ?? 'data/singhglobal.sqlite';
    return new SqliteVaultRepository(sqlitePath);
}

export async function seedRepositoryFromFixtures(
    repo: VaultRepository,
    importsDir: string,
    inboxDir: string,
    vaultDir: string,
    includeSampleInvoices = false,
): Promise<DmsDocument[]> {
    if (!(await repo.isEmpty())) {
        return [];
    }

    const originalsDir = join(vaultDir, 'originals');
    mkdirSync(originalsDir, { recursive: true });

    const statements = await ingestAllBankFolders(importsDir);
    for (const stmt of statements) {
        const rollup = rollupStatementWithCobol(stmt);
        await repo.upsertStatement(stmt, rollup.balanced);
    }

    const scanned = scanInboxDocuments(inboxDir).map((doc) => {
        if (existsSync(doc.sourceFile)) {
            const safeName = basename(doc.sourceFile).replace(/[^A-Za-z0-9._-]/g, '_');
            const vaultPath = join(originalsDir, `${doc.sha256.slice(0, 12)}_${safeName}`);
            copyFileSync(doc.sourceFile, vaultPath);
            return { ...doc, sourceFile: vaultPath };
        }
        return doc;
    });

    const inserted = await repo.insertDocuments(scanned);

    const match = matchDmsTransactionsWithCobol(inserted.documents, statements);
    await repo.saveLinks(match.links);

    if (includeSampleInvoices) {
        const triage = triageInvoicesWithCobol(SEED_TRIAGE_INVOICES);
        await repo.upsertInvoiceDecisions(SEED_TRIAGE_INVOICES, triage.decisions);
    }

    await repo.recordAudit({
        actorType: 'worker',
        action: 'seed_fixtures',
        entityType: 'workspace',
        metadata: { statements: statements.length, documents: inserted.insertedCount },
    });
    return inserted.documents;
}

export async function rematchAllStoredDocuments(repo: VaultRepository): Promise<void> {
    const { documents } = await repo.searchDocuments('*');
    const transactions = await repo.listTransactions();
    if (documents.length === 0 || transactions.length === 0) {
        return;
    }

    const byKey = new Map<string, ParsedStatement>();
    for (const tx of transactions) {
        const key = `${tx.bankId}:${tx.accountIban}`;
        let stmt = byKey.get(key);
        if (!stmt) {
            stmt = {
                bankId: tx.bankId,
                statementId: key,
                accountIban: tx.accountIban,
                currency: tx.currency,
                openingBalance: null,
                closingBalance: null,
                transactions: [],
                sourceFile: 'db',
                fileSha256: key,
            };
            byKey.set(key, stmt);
        }
        stmt.transactions.push(tx);
    }

    const match = matchDmsTransactionsWithCobol(documents, Array.from(byKey.values()));
    await repo.saveLinks(match.links);
}
