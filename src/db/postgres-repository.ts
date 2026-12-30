import { type AuditEntry, nextAuditEntry } from '../audit/audit-log.ts';
import { dumpPostgres } from '../backup/postgres-dump.ts';
import { invoiceIdFor } from '../dms/invoice-extractor.ts';
import type { BillStatus, DmsDocStatus, DmsDocType, DmsDocument, DmsTransactionLink } from '../dms/vault.ts';
import type { ExtractedInvoice, InvoiceDecision, RegisterStatus, TriageReason, UncheckedField } from '../domain/invoice-triage.ts';
import type { BankId, Currency, NormalizedTransaction, ParsedStatement } from '../domain/types.ts';
import { filterDocuments, findSnippet, foldForSearch, parseGuessed, parseSearchTerms, toStoredText } from './document-search.ts';
import { type InsurancePolicy, itemsFromText, itemsToText, type PolicyKind, type PremiumPeriod } from '../insurance/policy.ts';
import type {
    DocumentInsertResult,
    DocumentMetadataPatch,
    DocumentSearchOptions,
    DocumentSearchResult,
    RepositoryAuditEntry,
    StatementUpsertResult,
    StoredAccount,
    StoredInvoiceCheck,
    StoredLink,
    TrashedDocument,
    VaultRepository,
} from './repository.ts';

interface PgPool {
    query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[]; rowCount: number | null }>;
    end(): Promise<void>;
}

interface AuditRow {
    entry_no: number;
    recorded_at: string;
    actor_type: string;
    action: string;
    entity_type: string;
    details: string;
    hash: string;
}

function buildCanonicalPath(doc: DmsDocument, asn: number): string {
    const compact = doc.date.replaceAll('-', '').slice(0, 8).padEnd(8, '0');
    const year = compact.slice(0, 4);
    const padded = asn.toString().padStart(6, '0');
    return `${year}/${doc.docType}/${compact}_ASN${padded}.pdf`;
}

export class PostgresVaultRepository implements VaultRepository {
    readonly backupExtension = 'dump';
    private readonly connectionString: string;
    private pool: PgPool | null = null;
    private workspaceId: string | null = null;
    private lastAudit: Promise<void> = Promise.resolve();

    constructor(connectionString: string) {
        this.connectionString = connectionString;
    }

    async init(): Promise<void> {
        if (this.pool) {
            return;
        }
        const pgModule = (await import('pg')) as { default?: { Pool: new (cfg: { connectionString: string }) => PgPool }; Pool?: new (cfg: { connectionString: string }) => PgPool };
        const PoolCtor = pgModule.Pool ?? pgModule.default?.Pool;
        if (!PoolCtor) {
            throw new Error('pg Pool constructor unavailable');
        }
        this.pool = new PoolCtor({ connectionString: this.connectionString });

        await this.pool.query(
            `CREATE TABLE IF NOT EXISTS invoice_decisions (
                workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                invoice_id TEXT NOT NULL,
                invoice_number TEXT NOT NULL,
                vendor_uid TEXT,
                iban TEXT NOT NULL,
                currency CHAR(3) NOT NULL CHECK (currency IN ('CHF', 'EUR', 'USD')),
                total_minor BIGINT NOT NULL,
                decision TEXT NOT NULL CHECK (decision IN ('PAY', 'NOT_PAY')),
                reason TEXT NOT NULL,
                reread_required BOOLEAN NOT NULL DEFAULT FALSE,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (workspace_id, invoice_id)
            )`,
        );
        await this.pool.query(
            `ALTER TABLE invoice_decisions
                ADD COLUMN IF NOT EXISTS unchecked TEXT NOT NULL DEFAULT '',
                ADD COLUMN IF NOT EXISTS register_status TEXT,
                ADD COLUMN IF NOT EXISTS register_name TEXT`,
        );

        await this.pool.query(
            `CREATE TABLE IF NOT EXISTS document_texts (
                workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                doc_asn INTEGER NOT NULL,
                full_text TEXT NOT NULL,
                search_text TEXT NOT NULL,
                PRIMARY KEY (workspace_id, doc_asn)
            )`,
        );

        await this.pool.query(
            `CREATE TABLE IF NOT EXISTS insurance_policies (
                workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                id UUID NOT NULL,
                doc_asn INTEGER,
                kind TEXT NOT NULL,
                insurer TEXT NOT NULL,
                policy_number TEXT,
                coverage TEXT,
                currency CHAR(3) NOT NULL CHECK (currency IN ('CHF', 'EUR', 'USD')),
                deductible_minor BIGINT,
                premium_minor BIGINT,
                premium_period TEXT CHECK (premium_period IN ('MONTH', 'QUARTER', 'HALF_YEAR', 'YEAR')),
                end_date DATE,
                cancel_by DATE,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (workspace_id, id)
            )`,
        );

        await this.pool.query(`ALTER TABLE insurance_policies ADD COLUMN IF NOT EXISTS items TEXT NOT NULL DEFAULT '[]', ADD COLUMN IF NOT EXISTS person TEXT`);
        await this.pool.query(
            `CREATE TABLE IF NOT EXISTS policy_documents (
                workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                doc_asn INTEGER NOT NULL,
                policy_id UUID,
                PRIMARY KEY (workspace_id, doc_asn)
            )`,
        );

        await this.pool.query(
            `CREATE TABLE IF NOT EXISTS audit_entries (
                workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                entry_no INTEGER NOT NULL,
                recorded_at TEXT NOT NULL,
                actor_type TEXT NOT NULL,
                action TEXT NOT NULL,
                entity_type TEXT NOT NULL,
                details TEXT NOT NULL,
                hash TEXT NOT NULL,
                PRIMARY KEY (workspace_id, entry_no)
            )`,
        );

        await this.pool.query(
            `DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'bank_connections'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%revolut%'
                ) THEN
                    ALTER TABLE bank_connections DROP CONSTRAINT IF EXISTS bank_connections_bank_id_check;
                    ALTER TABLE bank_connections ADD CONSTRAINT bank_connections_bank_id_check
                        CHECK (bank_id IN ('zkb', 'ubs', 'postfinance', 'raiffeisen', 'valiant', 'revolut'));
                END IF;
            END $$`,
        );
        await this.pool.query('ALTER TABLE documents ADD COLUMN IF NOT EXISTS deleted_at TEXT');
        await this.pool.query('ALTER TABLE documents ADD COLUMN IF NOT EXISTS guessed TEXT');
        await this.pool.query('ALTER TABLE documents ADD COLUMN IF NOT EXISTS payment_status TEXT, ADD COLUMN IF NOT EXISTS paid_on TEXT');
        await this.pool.query('ALTER TABLE documents ADD COLUMN IF NOT EXISTS payment_file_on TEXT');
        await this.pool.query(
            `CREATE TABLE IF NOT EXISTS deleted_documents (
                workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                asn INTEGER NOT NULL,
                PRIMARY KEY (workspace_id, asn)
            )`,
        );

        const ws = await this.pool.query<{ id: string }>(
            `INSERT INTO workspaces (name, slug, base_currency)
             VALUES ('Singh Global', 'singh-global', 'CHF')
             ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
             RETURNING id`,
        );
        this.workspaceId = ws.rows[0].id;
    }

    private getPool(): PgPool {
        if (!this.pool || !this.workspaceId) {
            throw new Error('PostgresVaultRepository not initialized');
        }
        return this.pool;
    }

    private wsId(): string {
        if (!this.workspaceId) {
            throw new Error('PostgresVaultRepository workspace not initialized');
        }
        return this.workspaceId;
    }

    async isEmpty(): Promise<boolean> {
        const pool = this.getPool();
        const ws = this.wsId();
        const acct = await pool.query<{ cnt: string }>('SELECT COUNT(*) AS cnt FROM bank_accounts WHERE workspace_id = $1', [ws]);
        const doc = await pool.query<{ cnt: string }>(
            `SELECT (SELECT COUNT(*) FROM documents WHERE workspace_id = $1)
                  + (SELECT COUNT(*) FROM deleted_documents WHERE workspace_id = $1) AS cnt`, [ws]);
        return Number(acct.rows[0].cnt) === 0 && Number(doc.rows[0].cnt) === 0;
    }

    private async ensureBankConnection(bankId: BankId): Promise<string> {
        const pool = this.getPool();
        const ws = this.wsId();
        const existing = await pool.query<{ id: string }>(
            `SELECT id FROM bank_connections WHERE workspace_id = $1 AND bank_id = $2 LIMIT 1`,
            [ws, bankId],
        );
        if (existing.rows.length > 0) {
            return existing.rows[0].id;
        }
        const inserted = await pool.query<{ id: string }>(
            `INSERT INTO bank_connections (workspace_id, bank_id, connector_type, label)
             VALUES ($1, $2, 'camt053_folder', $3)
             RETURNING id`,
            [ws, bankId, bankId.toUpperCase()],
        );
        return inserted.rows[0].id;
    }

    async upsertStatement(statement: ParsedStatement, _balanced: boolean): Promise<StatementUpsertResult> {
        const pool = this.getPool();
        const ws = this.wsId();
        const connId = await this.ensureBankConnection(statement.bankId);
        const closeMinor = (statement.closingBalance?.signedMinor ?? 0n).toString();
        const balanceAsOf = statement.closingBalance?.date ?? null;

        const acctRes = await pool.query<{ id: string }>(
            `INSERT INTO bank_accounts (workspace_id, bank_connection_id, iban, currency, label, current_balance_minor, balance_as_of)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (workspace_id, iban, currency) DO UPDATE SET
               current_balance_minor = CASE WHEN EXCLUDED.balance_as_of < bank_accounts.balance_as_of
                   THEN bank_accounts.current_balance_minor ELSE EXCLUDED.current_balance_minor END,
               balance_as_of = GREATEST(bank_accounts.balance_as_of, EXCLUDED.balance_as_of)
             RETURNING id`,
            [ws, connId, statement.accountIban, statement.currency, statement.bankId.toUpperCase(), closeMinor, balanceAsOf],
        );
        const accountId = acctRes.rows[0].id;

        const existingJob = await pool.query<{ id: string }>(
            'SELECT id FROM ingestion_jobs WHERE workspace_id = $1 AND file_sha256 = $2',
            [ws, statement.fileSha256],
        );

        let jobId: string;
        let duplicate = false;
        if (existingJob.rows.length > 0) {
            jobId = existingJob.rows[0].id;
            duplicate = true;
        } else {
            const jobRes = await pool.query<{ id: string }>(
                `INSERT INTO ingestion_jobs (workspace_id, bank_connection_id, source_type, source_name, file_sha256, status, entries_count)
                 VALUES ($1, $2, $6, $3, $4, 'processed', $5)
                 RETURNING id`,
                [ws, connId, statement.sourceFile, statement.fileSha256, statement.transactions.length, statement.sourceType ?? 'camt053_xml'],
            );
            jobId = jobRes.rows[0].id;
        }

        let insertedTransactions = 0;
        for (const tx of statement.transactions) {
            const res = await pool.query(
                `INSERT INTO transactions (
                    workspace_id, bank_account_id, ingestion_job_id, booking_status, credit_debit, currency,
                    amount_minor, booking_date, value_date, acct_svcr_ref, ntry_ref, counterparty_name,
                    counterparty_iban, qr_reference, qr_reference_type, qr_reference_valid, remittance_info
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
                 ON CONFLICT (bank_account_id, acct_svcr_ref) DO NOTHING`,
                [
                    ws,
                    accountId,
                    jobId,
                    tx.bookingStatus,
                    tx.creditDebit,
                    tx.currency,
                    tx.amountMinor.toString(),
                    tx.bookingDate,
                    tx.valueDate,
                    tx.acctSvcrRef,
                    tx.ntryRef,
                    tx.counterpartyName,
                    tx.counterpartyIban,
                    tx.qrReference,
                    tx.qrReferenceType,
                    tx.qrReferenceValid,
                    tx.remittanceInfo,
                ],
            );
            insertedTransactions += res.rowCount ?? 0;
        }

        return { duplicate, insertedTransactions };
    }

    async listAccounts(): Promise<StoredAccount[]> {
        const pool = this.getPool();
        const ws = this.wsId();
        const res = await pool.query<{
            bank_id: string;
            iban: string;
            currency: string;
            current_balance_minor: string;
            balance_as_of: Date | string | null;
            tx_count: string;
        }>(
            `SELECT c.bank_id, a.iban, a.currency, a.current_balance_minor, a.balance_as_of,
                    (SELECT COUNT(*) FROM transactions t WHERE t.bank_account_id = a.id) AS tx_count
             FROM bank_accounts a
             JOIN bank_connections c ON c.id = a.bank_connection_id
             WHERE a.workspace_id = $1
             ORDER BY a.created_at ASC, a.iban ASC`,
            [ws],
        );

        return res.rows.map((r) => ({
            bankId: r.bank_id as BankId,
            iban: r.iban,
            currency: r.currency as Currency,
            closingBalanceMinor: BigInt(r.current_balance_minor),
            balanceAsOf: r.balance_as_of instanceof Date ? r.balance_as_of.toISOString().slice(0, 10) : r.balance_as_of,
            balanced: true,
            txCount: Number(r.tx_count),
        }));
    }

    async listTransactions(): Promise<NormalizedTransaction[]> {
        const pool = this.getPool();
        const ws = this.wsId();
        const res = await pool.query<{
            bank_id: string;
            iban: string;
            booking_status: string;
            credit_debit: string;
            currency: string;
            amount_minor: string;
            booking_date: Date | string;
            value_date: Date | string | null;
            acct_svcr_ref: string;
            ntry_ref: string | null;
            counterparty_name: string | null;
            counterparty_iban: string | null;
            qr_reference: string | null;
            qr_reference_type: string | null;
            qr_reference_valid: boolean | null;
            remittance_info: string | null;
        }>(
            `SELECT c.bank_id, a.iban, t.*
             FROM transactions t
             JOIN bank_accounts a ON a.id = t.bank_account_id
             JOIN bank_connections c ON c.id = a.bank_connection_id
             WHERE t.workspace_id = $1
             ORDER BY t.booking_date ASC, t.created_at ASC`,
            [ws],
        );

        return res.rows.map((r) => ({
            bankId: r.bank_id as BankId,
            accountIban: r.iban,
            bookingStatus: r.booking_status as 'PENDING' | 'BOOKED',
            creditDebit: r.credit_debit as 'CRDT' | 'DBIT',
            currency: r.currency as Currency,
            amountMinor: BigInt(r.amount_minor),
            bookingDate: r.booking_date instanceof Date ? r.booking_date.toISOString().slice(0, 10) : String(r.booking_date),
            valueDate:
                r.value_date instanceof Date
                    ? r.value_date.toISOString().slice(0, 10)
                    : r.value_date,
            acctSvcrRef: r.acct_svcr_ref,
            ntryRef: r.ntry_ref,
            counterpartyName: r.counterparty_name,
            counterpartyIban: r.counterparty_iban,
            qrReference: r.qr_reference,
            qrReferenceType: r.qr_reference_type as 'QRR' | 'SCOR' | null,
            qrReferenceValid: r.qr_reference_valid,
            remittanceInfo: r.remittance_info,
            sourceFile: 'postgres',
        }));
    }

    async deleteTransactions(iban: string, refs: readonly string[]): Promise<void> {
        for (const ref of refs) {
            await this.getPool().query(
                `DELETE FROM transactions WHERE workspace_id = $1 AND acct_svcr_ref = $2
                 AND bank_account_id IN (SELECT id FROM bank_accounts WHERE workspace_id = $1 AND iban = $3)`,
                [this.wsId(), ref, iban],
            );
        }
    }

    private async ensureCorrespondent(name: string, iban: string | null): Promise<string> {
        const pool = this.getPool();
        const ws = this.wsId();
        const res = await pool.query<{ id: string }>(
            `INSERT INTO correspondents (workspace_id, name, iban)
             VALUES ($1, $2, $3)
             ON CONFLICT (workspace_id, name) DO UPDATE SET iban = COALESCE(EXCLUDED.iban, correspondents.iban)
             RETURNING id`,
            [ws, name, iban],
        );
        return res.rows[0].id;
    }

    private async ensureDocType(name: string): Promise<string> {
        const pool = this.getPool();
        const ws = this.wsId();
        const res = await pool.query<{ id: string }>(
            `INSERT INTO document_types (workspace_id, name)
             VALUES ($1, $2)
             ON CONFLICT (workspace_id, name) DO UPDATE SET name = EXCLUDED.name
             RETURNING id`,
            [ws, name],
        );
        return res.rows[0].id;
    }

    async insertDocuments(docs: readonly DmsDocument[]): Promise<DocumentInsertResult> {
        const pool = this.getPool();
        const ws = this.wsId();
        const maxRes = await pool.query<{ max_asn: number }>(
            `SELECT COALESCE(MAX(asn), 0) AS max_asn FROM (
                SELECT asn FROM documents WHERE workspace_id = $1
                UNION ALL SELECT asn FROM deleted_documents WHERE workspace_id = $1
             ) numbers`,
            [ws],
        );
        let nextAsn = Number(maxRes.rows[0].max_asn);
        let insertedCount = 0;
        let duplicatesSkipped = 0;
        const resultingDocs: DmsDocument[] = [];
        const restored: number[] = [];

        for (const doc of docs) {
            const existing = await pool.query<PgDocRow>(
                `${SELECT_DOCUMENT}
                 WHERE d.workspace_id = $1 AND d.file_sha256 = $2`,
                [ws, doc.sha256],
            );
            if (existing.rows.length > 0) {
                duplicatesSkipped += 1;
                if (existing.rows[0].deleted_at) {
                    await this.restoreDocument(existing.rows[0].asn);
                    restored.push(existing.rows[0].asn);
                }
                resultingDocs.push(pgRowToDmsDoc(existing.rows[0]));
                continue;
            }

            nextAsn = doc.asn > 0 ? Math.max(nextAsn, doc.asn) : nextAsn + 1;
            const asn = doc.asn > 0 ? doc.asn : nextAsn;
            const storagePath = doc.storagePath || buildCanonicalPath(doc, asn);
            const corrId = await this.ensureCorrespondent(doc.correspondent, doc.iban);
            const typeId = await this.ensureDocType(doc.docType);

            const inserted = await pool.query<{ id: string }>(
                `INSERT INTO documents (
                    workspace_id, correspondent_id, document_type_id, asn, title, original_filename,
                    original_path, archive_pdfa_path, file_sha256, ocr_text, qr_iban, qr_reference,
                    qr_amount_minor, qr_currency, due_date, guessed
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
                 RETURNING id`,
                [
                    ws,
                    corrId,
                    typeId,
                    asn,
                    doc.correspondent,
                    doc.sourceFile,
                    doc.sourceFile,
                    storagePath,
                    doc.sha256,
                    doc.excerpt ?? null,
                    doc.iban,
                    doc.qrrReference,
                    doc.amountMinor.toString(),
                    doc.currency,
                    doc.date,
                    (doc.guessed ?? []).join(','),
                ],
            );
            const docId = inserted.rows[0].id;

            for (const tagName of doc.tags) {
                const tagRes = await pool.query<{ id: string }>(
                    `INSERT INTO tags (workspace_id, name)
                     VALUES ($1, $2)
                     ON CONFLICT (workspace_id, name) DO UPDATE SET name = EXCLUDED.name
                     RETURNING id`,
                    [ws, tagName],
                );
                await pool.query(
                    'INSERT INTO document_tags (document_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
                    [docId, tagRes.rows[0].id],
                );
            }

            insertedCount += 1;
            resultingDocs.push({ ...doc, asn, storagePath });
        }

        return { insertedCount, duplicatesSkipped, documents: resultingDocs, restored };
    }

    async searchDocuments(query: string, options: DocumentSearchOptions = {}): Promise<DocumentSearchResult> {
        const pool = this.getPool();
        const ws = this.wsId();
        const res = await pool.query<PgDocRow>(
            `${SELECT_DOCUMENT}
             WHERE d.workspace_id = $1 AND d.deleted_at IS NULL
             ORDER BY d.asn ASC`,
            [ws],
        );
        const terms = parseSearchTerms(query);

        const textHits = new Map<string, Set<number>>();
        for (const term of terms) {
            const hits = await pool.query<{ doc_asn: number }>(
                'SELECT doc_asn FROM document_texts WHERE workspace_id = $1 AND strpos(search_text, $2) > 0',
                [ws, term],
            );
            textHits.set(term, new Set(hits.rows.map((r) => r.doc_asn)));
        }
        const found = filterDocuments(res.rows.map(pgRowToDmsDoc), terms, textHits, options);

        const snippets = new Map<number, string>();
        for (const { asn } of found.documents) {
            const matching = terms.filter((term) => textHits.get(term)?.has(asn));
            const text = matching.length > 0 ? await this.getDocumentText(asn) : null;
            const snippet = text && findSnippet(text, matching);
            if (snippet) snippets.set(asn, snippet);
        }
        return { ...found, snippets };
    }

    async trashDocument(asn: number): Promise<boolean> {
        const res = await this.getPool().query(
            'UPDATE documents SET deleted_at = $1 WHERE workspace_id = $2 AND asn = $3 AND deleted_at IS NULL',
            [new Date().toISOString(), this.wsId(), asn],
        );
        if ((res.rowCount ?? 0) === 0) return false;
        await this.removeLinks(asn);
        return true;
    }

    async restoreDocument(asn: number): Promise<DmsDocument | null> {
        const res = await this.getPool().query(
            'UPDATE documents SET deleted_at = NULL WHERE workspace_id = $1 AND asn = $2 AND deleted_at IS NOT NULL',
            [this.wsId(), asn],
        );
        return (res.rowCount ?? 0) === 0 ? null : this.getDocumentByAsn(asn);
    }

    async listTrash(): Promise<TrashedDocument[]> {
        const res = await this.getPool().query<PgDocRow & { deleted_at: string }>(
            `${SELECT_DOCUMENT}
             WHERE d.workspace_id = $1 AND d.deleted_at IS NOT NULL
             ORDER BY d.deleted_at DESC, d.asn DESC`,
            [this.wsId()],
        );
        return res.rows.map((r) => ({ ...pgRowToDmsDoc(r), deletedAt: r.deleted_at }));
    }

    async deleteTrashedDocument(asn: number): Promise<boolean> {
        // One statement, so either everything is gone or nothing. Tags and
        // links go with the document.
        const res = await this.getPool().query(
            `WITH gone AS (
                DELETE FROM documents WHERE workspace_id = $1 AND asn = $2 AND deleted_at IS NOT NULL RETURNING asn
             ), noted AS (
                INSERT INTO deleted_documents (workspace_id, asn) SELECT $1::uuid, asn FROM gone ON CONFLICT DO NOTHING
             ), texts AS (
                DELETE FROM document_texts WHERE workspace_id = $1 AND doc_asn IN (SELECT asn FROM gone)
             ), decisions AS (
                DELETE FROM invoice_decisions WHERE workspace_id = $1 AND invoice_id = $3 AND EXISTS (SELECT 1 FROM gone)
             ), policies AS (
                UPDATE insurance_policies SET doc_asn = NULL WHERE workspace_id = $1 AND doc_asn IN (SELECT asn FROM gone)
             ), policy_docs AS (
                DELETE FROM policy_documents WHERE workspace_id = $1 AND doc_asn IN (SELECT asn FROM gone)
             )
             SELECT asn FROM gone`,
            [this.wsId(), asn, invoiceIdFor(asn)],
        );
        return res.rows.length > 0;
    }

    async saveDocumentText(asn: number, text: string): Promise<void> {
        const stored = toStoredText(text);
        await this.getPool().query(
            `INSERT INTO document_texts (workspace_id, doc_asn, full_text, search_text) VALUES ($1, $2, $3, $4)
             ON CONFLICT (workspace_id, doc_asn) DO UPDATE SET full_text = EXCLUDED.full_text, search_text = EXCLUDED.search_text`,
            [this.wsId(), asn, stored, foldForSearch(stored)],
        );
    }

    async getDocumentText(asn: number): Promise<string | null> {
        const res = await this.getPool().query<{ full_text: string }>(
            'SELECT full_text FROM document_texts WHERE workspace_id = $1 AND doc_asn = $2',
            [this.wsId(), asn],
        );
        return res.rows[0]?.full_text ?? null;
    }

    async listDocumentsWithoutText(): Promise<DmsDocument[]> {
        const res = await this.getPool().query<PgDocRow>(
            `${SELECT_DOCUMENT}
             WHERE d.workspace_id = $1 AND d.deleted_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM document_texts t WHERE t.workspace_id = d.workspace_id AND t.doc_asn = d.asn)
             ORDER BY d.asn DESC`,
            [this.wsId()],
        );
        return res.rows.map(pgRowToDmsDoc);
    }

    async listEmptyTexts(): Promise<Set<number>> {
        const res = await this.getPool().query<{ doc_asn: number }>(
            "SELECT doc_asn FROM document_texts WHERE workspace_id = $1 AND full_text = ''",
            [this.wsId()],
        );
        return new Set(res.rows.map((r) => r.doc_asn));
    }

    async updateDocumentMetadata(asn: number, patch: DocumentMetadataPatch): Promise<DmsDocument | null> {
        const pool = this.getPool();
        const ws = this.wsId();
        const existing = await this.getDocumentByAsn(asn);
        if (!existing) {
            return null;
        }
        const nextType = patch.docType ?? existing.docType;
        const nextSender = patch.correspondent?.trim() || existing.correspondent;
        const nextPath = patch.storagePath ?? existing.storagePath;
        const corrId = await this.ensureCorrespondent(nextSender, existing.iban);
        const typeId = await this.ensureDocType(nextType);

        const updated = await pool.query<{ id: string }>(
            `UPDATE documents
             SET correspondent_id = $1, document_type_id = $2, title = $3, archive_pdfa_path = $4,
                 due_date = $5, qr_currency = $6, qr_amount_minor = $7, guessed = $8,
                 payment_status = $11, paid_on = $12, payment_file_on = $13
             WHERE workspace_id = $9 AND asn = $10
             RETURNING id`,
            [
                corrId,
                typeId,
                nextSender,
                nextPath,
                patch.date ?? existing.date,
                patch.currency ?? existing.currency,
                (patch.amountMinor ?? existing.amountMinor).toString(),
                (patch.guessed ?? existing.guessed)?.join(',') ?? null,
                ws,
                asn,
                (patch.paymentStatus === undefined ? existing.paymentStatus : patch.paymentStatus) ?? null,
                (patch.paidOn === undefined ? existing.paidOn : patch.paidOn) ?? null,
                (patch.paymentFileOn === undefined ? existing.paymentFileOn : patch.paymentFileOn) ?? null,
            ],
        );

        if (patch.tags && updated.rows.length > 0) {
            const docId = updated.rows[0].id;
            await pool.query('DELETE FROM document_tags WHERE document_id = $1', [docId]);
            for (const tagName of patch.tags) {
                const tagRes = await pool.query<{ id: string }>(
                    `INSERT INTO tags (workspace_id, name) VALUES ($1, $2)
                     ON CONFLICT (workspace_id, name) DO UPDATE SET name = EXCLUDED.name
                     RETURNING id`,
                    [ws, tagName],
                );
                await pool.query(
                    'INSERT INTO document_tags (document_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
                    [docId, tagRes.rows[0].id],
                );
            }
        }

        return this.getDocumentByAsn(asn);
    }

    async listCategoryCounts(): Promise<Record<string, number>> {
        const pool = this.getPool();
        const ws = this.wsId();
        const res = await pool.query<{ doc_type: string; cnt: string }>(
            `SELECT COALESCE(dt.name, 'RECEIPT') AS doc_type, COUNT(*) AS cnt
             FROM documents d
             LEFT JOIN document_types dt ON dt.id = d.document_type_id
             WHERE d.workspace_id = $1 AND d.deleted_at IS NULL
             GROUP BY doc_type`,
            [ws],
        );
        const counts: Record<string, number> = {};
        for (const r of res.rows) {
            counts[r.doc_type] = Number(r.cnt);
        }
        return counts;
    }

    async getDocumentByAsn(asn: number): Promise<DmsDocument | null> {
        const pool = this.getPool();
        const ws = this.wsId();
        const res = await pool.query<PgDocRow>(
            `${SELECT_DOCUMENT}
             WHERE d.workspace_id = $1 AND d.asn = $2 AND d.deleted_at IS NULL`,
            [ws, asn],
        );
        return res.rows.length > 0 ? pgRowToDmsDoc(res.rows[0]) : null;
    }

    async saveLinks(links: readonly DmsTransactionLink[]): Promise<void> {
        const pool = this.getPool();
        const ws = this.wsId();

        for (const link of links) {
            const docRes = await pool.query<{ id: string }>(
                'SELECT id FROM documents WHERE workspace_id = $1 AND asn = $2',
                [ws, link.asn],
            );
            const txRes = await pool.query<{ id: string }>(
                'SELECT id FROM transactions WHERE workspace_id = $1 AND acct_svcr_ref = $2',
                [ws, link.txRef],
            );
            if (docRes.rows.length === 0 || txRes.rows.length === 0) {
                continue;
            }
            const strategyDb = link.strategy === 'EXACT_QRR' ? 'exact_qr' : 'iban_amount_date';
            await pool.query(
                `INSERT INTO document_transaction_links (workspace_id, document_id, transaction_id, match_strategy, confidence, review_status)
                 VALUES ($1, $2, $3, $4, $5, 'auto_confirmed')
                 ON CONFLICT (document_id, transaction_id) DO UPDATE SET
                   match_strategy = EXCLUDED.match_strategy,
                   confidence = EXCLUDED.confidence`,
                [ws, docRes.rows[0].id, txRes.rows[0].id, strategyDb, link.confidence],
            );
        }
    }

    async removeLinks(asn: number): Promise<void> {
        await this.getPool().query(
            'DELETE FROM document_transaction_links WHERE document_id IN (SELECT id FROM documents WHERE workspace_id = $1 AND asn = $2)',
            [this.wsId(), asn],
        );
    }

    async listLinks(): Promise<StoredLink[]> {
        const pool = this.getPool();
        const ws = this.wsId();
        const res = await pool.query<{
            asn: number;
            bank_id: string;
            acct_svcr_ref: string;
            match_strategy: string;
            confidence: string;
        }>(
            `SELECT d.asn, c.bank_id, t.acct_svcr_ref, l.match_strategy, l.confidence::text AS confidence
             FROM document_transaction_links l
             JOIN documents d ON d.id = l.document_id
             JOIN transactions t ON t.id = l.transaction_id
             JOIN bank_accounts a ON a.id = t.bank_account_id
             JOIN bank_connections c ON c.id = a.bank_connection_id
             WHERE l.workspace_id = $1
             ORDER BY d.asn ASC`,
            [ws],
        );

        return res.rows.map((r) => ({
            asn: r.asn,
            bankId: r.bank_id as BankId,
            txRef: r.acct_svcr_ref,
            strategy: r.match_strategy === 'exact_qr' ? 'EXACT_QRR' : 'AMOUNT_DATE',
            confidence: Number(r.confidence).toFixed(3),
        }));
    }

    async upsertInvoiceDecisions(
        invoices: readonly ExtractedInvoice[],
        decisions: readonly InvoiceDecision[],
    ): Promise<void> {
        const pool = this.getPool();
        const ws = this.wsId();
        const byId = new Map(invoices.map((i) => [i.id, i]));

        for (const d of decisions) {
            const inv = byId.get(d.invoiceId);
            if (!inv) {
                continue;
            }
            await pool.query(
                `INSERT INTO invoice_decisions (
                    workspace_id, invoice_id, invoice_number, vendor_uid, iban, currency, total_minor, decision, reason, reread_required,
                    unchecked, register_status, register_name
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
                 ON CONFLICT (workspace_id, invoice_id) DO NOTHING`,
                [
                    ws, inv.id, inv.invoiceNumber, inv.vendorUid, inv.iban, inv.currency, inv.totalMinor.toString(),
                    d.decision, d.reason, d.rereadRequired,
                    (d.unchecked ?? []).join(','), d.registerStatus ?? null, d.registerName ?? null,
                ],
            );
        }
    }

    async listInvoiceDecisions(): Promise<StoredInvoiceCheck[]> {
        const pool = this.getPool();
        const ws = this.wsId();
        const res = await pool.query<{
            invoice_id: string;
            invoice_number: string;
            vendor_uid: string | null;
            iban: string;
            currency: string;
            total_minor: string;
            decision: string;
            reason: string;
            reread_required: boolean;
            unchecked: string;
            register_status: string | null;
            register_name: string | null;
        }>('SELECT * FROM invoice_decisions WHERE workspace_id = $1 ORDER BY invoice_id ASC', [ws]);

        const trashed = new Set((await this.listTrash()).map((d) => invoiceIdFor(d.asn)));
        return res.rows.filter((r) => !trashed.has(r.invoice_id)).map((r) => ({
            invoiceId: r.invoice_id,
            invoiceNumber: r.invoice_number,
            vendorUid: r.vendor_uid,
            iban: r.iban,
            currency: r.currency as Currency,
            totalMinor: BigInt(r.total_minor),
            decision: r.decision as 'PAY' | 'NOT_PAY',
            reason: r.reason as TriageReason,
            unchecked: r.unchecked.split(',').filter(Boolean) as UncheckedField[],
            registerStatus: r.register_status as RegisterStatus | null,
            registerName: r.register_name,
            rereadRequired: r.reread_required,
        }));
    }

    async updateInvoiceDecision(
        invoiceId: string,
        decision: 'PAY' | 'NOT_PAY',
        reason?: TriageReason,
    ): Promise<StoredInvoiceCheck | null> {
        const pool = this.getPool();
        const ws = this.wsId();
        const nextReason: TriageReason = reason ?? (decision === 'PAY' ? 'OK' : 'BLACKLISTED');
        const res = await pool.query(
            `UPDATE invoice_decisions
             SET decision = $1, reason = $2, reread_required = FALSE, updated_at = now()
             WHERE workspace_id = $3 AND invoice_id = $4`,
            [decision, nextReason, ws, invoiceId],
        );
        if ((res.rowCount ?? 0) === 0) {
            return null;
        }
        const all = await this.listInvoiceDecisions();
        return all.find((x) => x.invoiceId === invoiceId) ?? null;
    }

    async listPolicies(): Promise<InsurancePolicy[]> {
        // Dates as text, so the server's time zone cannot move them by a day.
        const res = await this.getPool().query<{
            id: string;
            doc_asn: number | null;
            kind: string;
            insurer: string;
            policy_number: string | null;
            coverage: string | null;
            currency: string;
            deductible_minor: string | null;
            premium_minor: string | null;
            premium_period: string | null;
            end_text: string | null;
            cancel_text: string | null;
            items: string;
            person: string | null;
        }>(
            `SELECT *, end_date::text AS end_text, cancel_by::text AS cancel_text
             FROM insurance_policies
             WHERE workspace_id = $1
             ORDER BY cancel_by ASC NULLS LAST, insurer, id`,
            [this.wsId()],
        );
        return res.rows.map((r) => ({
            id: r.id,
            docAsn: r.doc_asn,
            kind: r.kind as PolicyKind,
            insurer: r.insurer,
            person: r.person,
            policyNumber: r.policy_number,
            coverage: r.coverage,
            currency: r.currency as Currency,
            deductibleMinor: r.deductible_minor === null ? null : BigInt(r.deductible_minor),
            premiumMinor: r.premium_minor === null ? null : BigInt(r.premium_minor),
            premiumPeriod: r.premium_period as PremiumPeriod | null,
            endDate: r.end_text,
            cancelBy: r.cancel_text,
            items: itemsFromText(r.items),
        }));
    }

    async savePolicy(p: InsurancePolicy): Promise<void> {
        await this.getPool().query(
            `INSERT INTO insurance_policies (
                workspace_id, id, doc_asn, kind, insurer, policy_number, coverage, currency,
                deductible_minor, premium_minor, premium_period, end_date, cancel_by, items, person
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
             ON CONFLICT (workspace_id, id) DO UPDATE SET
                doc_asn = EXCLUDED.doc_asn, kind = EXCLUDED.kind, insurer = EXCLUDED.insurer,
                policy_number = EXCLUDED.policy_number, coverage = EXCLUDED.coverage, currency = EXCLUDED.currency,
                deductible_minor = EXCLUDED.deductible_minor, premium_minor = EXCLUDED.premium_minor,
                premium_period = EXCLUDED.premium_period, end_date = EXCLUDED.end_date,
                cancel_by = EXCLUDED.cancel_by, items = EXCLUDED.items, person = EXCLUDED.person, updated_at = now()`,
            [
                this.wsId(), p.id, p.docAsn, p.kind, p.insurer, p.policyNumber, p.coverage, p.currency,
                p.deductibleMinor?.toString() ?? null, p.premiumMinor?.toString() ?? null, p.premiumPeriod, p.endDate, p.cancelBy,
                itemsToText(p.items), p.person,
            ],
        );
    }

    async deletePolicy(id: string): Promise<boolean> {
        await this.getPool().query('UPDATE policy_documents SET policy_id = NULL WHERE workspace_id = $1 AND policy_id = $2', [this.wsId(), id]);
        const res = await this.getPool().query('DELETE FROM insurance_policies WHERE workspace_id = $1 AND id = $2', [this.wsId(), id]);
        return (res.rowCount ?? 0) > 0;
    }

    async savePolicyDocument(asn: number, policyId: string | null): Promise<void> {
        await this.getPool().query(
            `INSERT INTO policy_documents (workspace_id, doc_asn, policy_id) VALUES ($1, $2, $3)
             ON CONFLICT (workspace_id, doc_asn) DO UPDATE SET policy_id = EXCLUDED.policy_id`,
            [this.wsId(), asn, policyId],
        );
    }

    async listPolicyDocuments(): Promise<Array<{ asn: number; policyId: string | null }>> {
        const res = await this.getPool().query<{ doc_asn: number; policy_id: string | null }>(
            'SELECT doc_asn, policy_id FROM policy_documents WHERE workspace_id = $1 ORDER BY doc_asn',
            [this.wsId()],
        );
        return res.rows.map((r) => ({ asn: r.doc_asn, policyId: r.policy_id }));
    }

    /** One at a time, because each entry needs the checksum of the one before. */
    recordAudit(entry: RepositoryAuditEntry): Promise<void> {
        const result = this.lastAudit.then(() => this.insertAudit(entry));
        this.lastAudit = result.catch(() => {});
        return result;
    }

    private async insertAudit(entry: RepositoryAuditEntry): Promise<void> {
        const pool = this.getPool();
        const ws = this.wsId();
        for (let attempt = 1; ; attempt += 1) {
            const last = await pool.query<{ entry_no: number; hash: string }>(
                'SELECT entry_no, hash FROM audit_entries WHERE workspace_id = $1 ORDER BY entry_no DESC LIMIT 1',
                [ws],
            );
            const row = last.rows[0];
            const e = nextAuditEntry(row ? { entryNo: row.entry_no, hash: row.hash } : null, entry);
            const res = await pool.query(
                `INSERT INTO audit_entries (workspace_id, entry_no, recorded_at, actor_type, action, entity_type, details, hash)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 ON CONFLICT DO NOTHING`,
                [ws, e.entryNo, e.recordedAt, e.actorType, e.action, e.entityType, e.details, e.hash],
            );
            if (res.rowCount === 1) return;
            // Another process used this number first.
            if (attempt === 5) throw new Error('Could not write the audit log');
        }
    }

    async listAuditEntries(): Promise<AuditEntry[]> {
        const { rows } = await this.getPool().query<AuditRow>('SELECT * FROM audit_entries WHERE workspace_id = $1 ORDER BY entry_no', [this.wsId()]);
        return rows.map((r) => ({
            entryNo: r.entry_no,
            recordedAt: r.recorded_at,
            actorType: r.actor_type as AuditEntry['actorType'],
            action: r.action,
            entityType: r.entity_type,
            details: r.details,
            hash: r.hash,
        }));
    }

    async backupTo(path: string): Promise<void> {
        await dumpPostgres(this.connectionString, path);
    }

    async close(): Promise<void> {
        if (this.pool) {
            await this.pool.end();
            this.pool = null;
            this.workspaceId = null;
        }
    }
}

/** Every document read must include tags_csv; pgRowToDmsDoc depends on it. */
const SELECT_DOCUMENT = `SELECT d.*, c.name AS correspondent_name, dt.name AS doc_type_name,
        COALESCE((SELECT string_agg(tg.name, ',' ORDER BY tg.name) FROM document_tags dtg JOIN tags tg ON tg.id = dtg.tag_id WHERE dtg.document_id = d.id), '') AS tags_csv
    FROM documents d
    LEFT JOIN correspondents c ON c.id = d.correspondent_id
    LEFT JOIN document_types dt ON dt.id = d.document_type_id`;

interface PgDocRow {
    asn: number;
    file_sha256: string;
    due_date: Date | string | null;
    doc_type_name: string | null;
    correspondent_name: string | null;
    title: string;
    qr_currency: string | null;
    qr_amount_minor: string | null;
    qr_reference: string | null;
    qr_iban: string | null;
    ocr_text: string | null;
    tags_csv: string;
    archive_pdfa_path: string | null;
    original_path: string;
    deleted_at: string | null;
    guessed: string | null;
    payment_status: string | null;
    paid_on: string | null;
    payment_file_on: string | null;
}

function pgRowToDmsDoc(row: PgDocRow): DmsDocument {
    const date =
        row.due_date instanceof Date
            ? row.due_date.toISOString().slice(0, 10)
            : (row.due_date ?? '2026-11-01');
    const ccy = (row.qr_currency ?? 'CHF').trim();
    const currency: Currency = ccy === 'EUR' || ccy === 'USD' ? ccy : 'CHF';
    return {
        asn: row.asn,
        sha256: row.file_sha256.trim(),
        date,
        docType: (row.doc_type_name ?? 'RECEIPT') as DmsDocType,
        correspondent: row.correspondent_name ?? row.title,
        currency,
        amountMinor: BigInt(row.qr_amount_minor ?? '0'),
        qrrReference: row.qr_reference,
        iban: row.qr_iban,
        tags: row.tags_csv
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
        storagePath: row.archive_pdfa_path ?? '',
        status: 'A' as DmsDocStatus,
        sourceFile: row.original_path,
        excerpt: row.ocr_text ?? null,
        guessed: parseGuessed(row.guessed),
        paymentStatus: row.payment_status as BillStatus | null,
        paidOn: row.paid_on,
        paymentFileOn: row.payment_file_on,
    };
}
