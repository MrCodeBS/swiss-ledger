import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type AuditEntry, nextAuditEntry } from '../audit/audit-log.ts';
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

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bank_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bank_id TEXT NOT NULL,
    iban TEXT NOT NULL,
    currency TEXT NOT NULL,
    closing_balance_minor TEXT NOT NULL DEFAULT '0',
    balance_as_of TEXT,
    balanced INTEGER NOT NULL DEFAULT 1,
    UNIQUE (iban, currency)
);

CREATE TABLE IF NOT EXISTS ingestion_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_type TEXT NOT NULL,
    source_name TEXT NOT NULL,
    file_sha256 TEXT NOT NULL UNIQUE,
    entries_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bank_id TEXT NOT NULL,
    account_iban TEXT NOT NULL,
    booking_status TEXT NOT NULL,
    credit_debit TEXT NOT NULL,
    currency TEXT NOT NULL,
    amount_minor TEXT NOT NULL,
    booking_date TEXT NOT NULL,
    value_date TEXT,
    acct_svcr_ref TEXT NOT NULL,
    ntry_ref TEXT,
    counterparty_name TEXT,
    counterparty_iban TEXT,
    qr_reference TEXT,
    qr_reference_type TEXT,
    qr_reference_valid INTEGER,
    remittance_info TEXT,
    source_file TEXT NOT NULL,
    UNIQUE (account_iban, acct_svcr_ref)
);

CREATE TABLE IF NOT EXISTS documents (
    asn INTEGER PRIMARY KEY,
    sha256 TEXT NOT NULL UNIQUE,
    doc_date TEXT NOT NULL,
    doc_type TEXT NOT NULL,
    correspondent TEXT NOT NULL,
    currency TEXT NOT NULL,
    amount_minor TEXT NOT NULL,
    qrr_reference TEXT,
    iban TEXT,
    tags_json TEXT NOT NULL DEFAULT '[]',
    storage_path TEXT NOT NULL,
    original_path TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'A',
    excerpt TEXT,
    deleted_at TEXT,
    guessed TEXT,
    payment_status TEXT,
    paid_on TEXT,
    payment_file_on TEXT
);

CREATE TABLE IF NOT EXISTS deleted_documents (
    asn INTEGER PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS document_texts (
    doc_asn INTEGER PRIMARY KEY,
    full_text TEXT NOT NULL,
    search_text TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS document_transaction_links (
    doc_asn INTEGER NOT NULL,
    bank_id TEXT NOT NULL,
    tx_ref TEXT NOT NULL,
    strategy TEXT NOT NULL,
    confidence TEXT NOT NULL,
    PRIMARY KEY (doc_asn, tx_ref)
);

CREATE TABLE IF NOT EXISTS invoice_decisions (
    invoice_id TEXT PRIMARY KEY,
    invoice_number TEXT NOT NULL,
    vendor_uid TEXT,
    iban TEXT NOT NULL,
    currency TEXT NOT NULL,
    total_minor TEXT NOT NULL,
    decision TEXT NOT NULL,
    reason TEXT NOT NULL,
    reread_required INTEGER NOT NULL DEFAULT 0,
    unchecked TEXT NOT NULL DEFAULT '',
    register_status TEXT,
    register_name TEXT
);

CREATE TABLE IF NOT EXISTS insurance_policies (
    id TEXT PRIMARY KEY,
    doc_asn INTEGER,
    kind TEXT NOT NULL,
    insurer TEXT NOT NULL,
    policy_number TEXT,
    coverage TEXT,
    currency TEXT NOT NULL,
    deductible_minor TEXT,
    premium_minor TEXT,
    premium_period TEXT,
    end_date TEXT,
    cancel_by TEXT,
    items TEXT NOT NULL DEFAULT '[]',
    person TEXT
);

CREATE TABLE IF NOT EXISTS policy_documents (
    doc_asn INTEGER PRIMARY KEY,
    policy_id TEXT
);

CREATE TABLE IF NOT EXISTS audit_entries (
    entry_no INTEGER PRIMARY KEY,
    recorded_at TEXT NOT NULL,
    actor_type TEXT NOT NULL,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    details TEXT NOT NULL,
    hash TEXT NOT NULL
);
`;

interface AuditRow {
    entry_no: number;
    recorded_at: string;
    actor_type: string;
    action: string;
    entity_type: string;
    details: string;
    hash: string;
}

interface PolicyRow {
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
    end_date: string | null;
    cancel_by: string | null;
    items: string;
    person: string | null;
}

function buildCanonicalPath(doc: DmsDocument, asn: number): string {
    const compact = doc.date.replaceAll('-', '').slice(0, 8).padEnd(8, '0');
    const year = compact.slice(0, 4);
    const padded = asn.toString().padStart(6, '0');
    return `${year}/${doc.docType}/${compact}_ASN${padded}.pdf`;
}

export class SqliteVaultRepository implements VaultRepository {
    readonly backupExtension = 'sqlite';
    private readonly dbPath: string;
    private db: DatabaseSync | null = null;

    constructor(dbPath = 'data/singhglobal.sqlite') {
        this.dbPath = dbPath;
    }

    async init(): Promise<void> {
        if (this.db) {
            return;
        }
        if (this.dbPath !== ':memory:') {
            mkdirSync(dirname(this.dbPath), { recursive: true });
        }
        this.db = new DatabaseSync(this.dbPath);
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec(SCHEMA_SQL);
        const cols = this.db.prepare('PRAGMA table_info(documents)').all() as Array<{ name: string }>;
        if (!cols.some((c) => c.name === 'excerpt')) {
            this.db.exec('ALTER TABLE documents ADD COLUMN excerpt TEXT;');
        }
        if (!cols.some((c) => c.name === 'deleted_at')) {
            this.db.exec('ALTER TABLE documents ADD COLUMN deleted_at TEXT;');
        }
        if (!cols.some((c) => c.name === 'guessed')) {
            this.db.exec('ALTER TABLE documents ADD COLUMN guessed TEXT;');
        }
        if (!cols.some((c) => c.name === 'payment_status')) {
            this.db.exec('ALTER TABLE documents ADD COLUMN payment_status TEXT; ALTER TABLE documents ADD COLUMN paid_on TEXT;');
        }
        if (!cols.some((c) => c.name === 'payment_file_on')) {
            this.db.exec('ALTER TABLE documents ADD COLUMN payment_file_on TEXT;');
        }
        const checkCols = this.db.prepare('PRAGMA table_info(invoice_decisions)').all() as Array<{ name: string }>;
        if (!checkCols.some((c) => c.name === 'unchecked')) {
            this.db.exec(`ALTER TABLE invoice_decisions ADD COLUMN unchecked TEXT NOT NULL DEFAULT '';
                ALTER TABLE invoice_decisions ADD COLUMN register_status TEXT;
                ALTER TABLE invoice_decisions ADD COLUMN register_name TEXT;`);
        }
        const policyCols = this.db.prepare('PRAGMA table_info(insurance_policies)').all() as Array<{ name: string }>;
        if (!policyCols.some((c) => c.name === 'items')) {
            this.db.exec(`ALTER TABLE insurance_policies ADD COLUMN items TEXT NOT NULL DEFAULT '[]';`);
        }
        if (!policyCols.some((c) => c.name === 'person')) {
            this.db.exec('ALTER TABLE insurance_policies ADD COLUMN person TEXT;');
        }
    }

    private conn(): DatabaseSync {
        if (!this.db) {
            throw new Error('SqliteVaultRepository not initialized');
        }
        return this.db;
    }

    async isEmpty(): Promise<boolean> {
        const db = this.conn();
        const acctRow = db.prepare('SELECT COUNT(*) AS cnt FROM bank_accounts').get() as { cnt: number };
        const docRow = db.prepare('SELECT (SELECT COUNT(*) FROM documents) + (SELECT COUNT(*) FROM deleted_documents) AS cnt').get() as { cnt: number };
        return acctRow.cnt === 0 && docRow.cnt === 0;
    }

    async upsertStatement(statement: ParsedStatement, balanced: boolean): Promise<StatementUpsertResult> {
        const db = this.conn();
        const existingJob = db
            .prepare('SELECT id FROM ingestion_jobs WHERE file_sha256 = ?')
            .get(statement.fileSha256) as { id: number } | undefined;

        const closeMinor = statement.closingBalance?.signedMinor ?? 0n;
        const balanceAsOf = statement.closingBalance?.date ?? null;

        db.prepare(
            `INSERT INTO bank_accounts (bank_id, iban, currency, closing_balance_minor, balance_as_of, balanced)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (iban, currency) DO UPDATE SET
               bank_id = excluded.bank_id,
               closing_balance_minor = excluded.closing_balance_minor,
               balance_as_of = excluded.balance_as_of,
               balanced = excluded.balanced
             WHERE bank_accounts.balance_as_of IS NULL OR excluded.balance_as_of >= bank_accounts.balance_as_of`,
        ).run(
            statement.bankId,
            statement.accountIban,
            statement.currency,
            closeMinor.toString(),
            balanceAsOf,
            balanced ? 1 : 0,
        );

        const insertTx = db.prepare(
            `INSERT OR IGNORE INTO transactions (
                bank_id, account_iban, booking_status, credit_debit, currency, amount_minor,
                booking_date, value_date, acct_svcr_ref, ntry_ref, counterparty_name,
                counterparty_iban, qr_reference, qr_reference_type, qr_reference_valid,
                remittance_info, source_file
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        let insertedTransactions = 0;
        for (const tx of statement.transactions) {
            const res = insertTx.run(
                tx.bankId,
                tx.accountIban,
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
                tx.qrReferenceValid === null ? null : tx.qrReferenceValid ? 1 : 0,
                tx.remittanceInfo,
                tx.sourceFile,
            );
            insertedTransactions += Number(res.changes);
        }

        if (existingJob) {
            return { duplicate: true, insertedTransactions };
        }

        db.prepare(
            'INSERT INTO ingestion_jobs (source_type, source_name, file_sha256, entries_count) VALUES (?, ?, ?, ?)',
        ).run(statement.sourceType ?? 'camt053_xml', statement.sourceFile, statement.fileSha256, statement.transactions.length);

        return { duplicate: false, insertedTransactions };
    }

    async listAccounts(): Promise<StoredAccount[]> {
        const db = this.conn();
        const rows = db
            .prepare(
                `SELECT a.bank_id, a.iban, a.currency, a.closing_balance_minor, a.balance_as_of, a.balanced,
                        (SELECT COUNT(*) FROM transactions t WHERE t.account_iban = a.iban AND t.currency = a.currency) AS tx_count
                 FROM bank_accounts a
                 ORDER BY a.id ASC`,
            )
            .all() as Array<{
            bank_id: string;
            iban: string;
            currency: string;
            closing_balance_minor: string;
            balance_as_of: string | null;
            balanced: number;
            tx_count: number;
        }>;

        return rows.map((r) => ({
            bankId: r.bank_id as BankId,
            iban: r.iban,
            currency: r.currency as Currency,
            closingBalanceMinor: BigInt(r.closing_balance_minor),
            balanceAsOf: r.balance_as_of,
            balanced: r.balanced === 1,
            txCount: r.tx_count,
        }));
    }

    async listTransactions(): Promise<NormalizedTransaction[]> {
        const db = this.conn();
        const rows = db
            .prepare('SELECT * FROM transactions ORDER BY booking_date ASC, id ASC')
            .all() as Array<{
            bank_id: string;
            account_iban: string;
            booking_status: string;
            credit_debit: string;
            currency: string;
            amount_minor: string;
            booking_date: string;
            value_date: string | null;
            acct_svcr_ref: string;
            ntry_ref: string | null;
            counterparty_name: string | null;
            counterparty_iban: string | null;
            qr_reference: string | null;
            qr_reference_type: string | null;
            qr_reference_valid: number | null;
            remittance_info: string | null;
            source_file: string;
        }>;

        return rows.map((r) => ({
            bankId: r.bank_id as BankId,
            accountIban: r.account_iban,
            bookingStatus: r.booking_status as 'PENDING' | 'BOOKED',
            creditDebit: r.credit_debit as 'CRDT' | 'DBIT',
            currency: r.currency as Currency,
            amountMinor: BigInt(r.amount_minor),
            bookingDate: r.booking_date,
            valueDate: r.value_date,
            acctSvcrRef: r.acct_svcr_ref,
            ntryRef: r.ntry_ref,
            counterpartyName: r.counterparty_name,
            counterpartyIban: r.counterparty_iban,
            qrReference: r.qr_reference,
            qrReferenceType: r.qr_reference_type as 'QRR' | 'SCOR' | null,
            qrReferenceValid: r.qr_reference_valid === null ? null : r.qr_reference_valid === 1,
            remittanceInfo: r.remittance_info,
            sourceFile: r.source_file,
        }));
    }

    async deleteTransactions(iban: string, refs: readonly string[]): Promise<void> {
        const db = this.conn();
        const deleteTx = db.prepare('DELETE FROM transactions WHERE account_iban = ? AND acct_svcr_ref = ?');
        const deleteLinks = db.prepare('DELETE FROM document_transaction_links WHERE tx_ref = ?');
        for (const ref of refs) {
            if (Number(deleteTx.run(iban, ref).changes) > 0) deleteLinks.run(ref);
        }
    }

    async insertDocuments(docs: readonly DmsDocument[]): Promise<DocumentInsertResult> {
        const db = this.conn();
        const maxRow = db.prepare(
            'SELECT COALESCE(MAX(asn), 0) AS max_asn FROM (SELECT asn FROM documents UNION ALL SELECT asn FROM deleted_documents)',
        ).get() as {
            max_asn: number;
        };
        let nextAsn = maxRow.max_asn;
        let insertedCount = 0;
        let duplicatesSkipped = 0;
        const resultingDocs: DmsDocument[] = [];
        const restored: number[] = [];

        const findBySha = db.prepare('SELECT * FROM documents WHERE sha256 = ?');
        const insertStmt = db.prepare(
            `INSERT INTO documents (
                asn, sha256, doc_date, doc_type, correspondent, currency, amount_minor,
                qrr_reference, iban, tags_json, storage_path, original_path, status, excerpt, guessed
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        for (const doc of docs) {
            const existing = findBySha.get(doc.sha256) as DocRow | undefined;
            if (existing) {
                duplicatesSkipped += 1;
                if (existing.deleted_at) {
                    await this.restoreDocument(existing.asn);
                    restored.push(existing.asn);
                }
                resultingDocs.push(rowToDmsDoc(existing));
                continue;
            }

            nextAsn = doc.asn > 0 ? Math.max(nextAsn, doc.asn) : nextAsn + 1;
            const asn = doc.asn > 0 ? doc.asn : nextAsn;
            const storagePath = doc.storagePath || buildCanonicalPath(doc, asn);

            insertStmt.run(
                asn,
                doc.sha256,
                doc.date,
                doc.docType,
                doc.correspondent,
                doc.currency,
                doc.amountMinor.toString(),
                doc.qrrReference,
                doc.iban,
                JSON.stringify(doc.tags),
                storagePath,
                doc.sourceFile,
                doc.status || 'A',
                doc.excerpt ?? null,
                (doc.guessed ?? []).join(','),
            );

            insertedCount += 1;
            resultingDocs.push({
                ...doc,
                asn,
                storagePath,
            });
        }

        return { insertedCount, duplicatesSkipped, documents: resultingDocs, restored };
    }

    async searchDocuments(query: string, options: DocumentSearchOptions = {}): Promise<DocumentSearchResult> {
        const db = this.conn();
        const rows = db.prepare('SELECT * FROM documents WHERE deleted_at IS NULL ORDER BY asn ASC').all() as DocRow[];
        const terms = parseSearchTerms(query);

        const findText = db.prepare('SELECT doc_asn FROM document_texts WHERE instr(search_text, ?) > 0');
        const textHits = new Map(
            terms.map((term) => [term, new Set((findText.all(term) as Array<{ doc_asn: number }>).map((r) => r.doc_asn))]),
        );
        const found = filterDocuments(rows.map(rowToDmsDoc), terms, textHits, options);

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
        const res = this.conn()
            .prepare('UPDATE documents SET deleted_at = ? WHERE asn = ? AND deleted_at IS NULL')
            .run(new Date().toISOString(), asn);
        if (Number(res.changes) === 0) return false;
        await this.removeLinks(asn);
        return true;
    }

    async restoreDocument(asn: number): Promise<DmsDocument | null> {
        const res = this.conn().prepare('UPDATE documents SET deleted_at = NULL WHERE asn = ? AND deleted_at IS NOT NULL').run(asn);
        return Number(res.changes) === 0 ? null : this.getDocumentByAsn(asn);
    }

    async listTrash(): Promise<TrashedDocument[]> {
        const rows = this.conn()
            .prepare('SELECT * FROM documents WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, asn DESC')
            .all() as unknown as Array<DocRow & { deleted_at: string }>;
        return rows.map((r) => ({ ...rowToDmsDoc(r), deletedAt: r.deleted_at }));
    }

    async deleteTrashedDocument(asn: number): Promise<boolean> {
        const db = this.conn();
        db.exec('BEGIN');
        try {
            const res = db.prepare('DELETE FROM documents WHERE asn = ? AND deleted_at IS NOT NULL').run(asn);
            const found = Number(res.changes) > 0;
            if (found) {
                db.prepare('INSERT OR IGNORE INTO deleted_documents (asn) VALUES (?)').run(asn);
                db.prepare('DELETE FROM document_texts WHERE doc_asn = ?').run(asn);
                db.prepare('DELETE FROM document_transaction_links WHERE doc_asn = ?').run(asn);
                db.prepare('DELETE FROM invoice_decisions WHERE invoice_id = ?').run(invoiceIdFor(asn));
                db.prepare('UPDATE insurance_policies SET doc_asn = NULL WHERE doc_asn = ?').run(asn);
                db.prepare('DELETE FROM policy_documents WHERE doc_asn = ?').run(asn);
            }
            db.exec('COMMIT');
            return found;
        } catch (err) {
            db.exec('ROLLBACK');
            throw err;
        }
    }

    async saveDocumentText(asn: number, text: string): Promise<void> {
        const stored = toStoredText(text);
        this.conn()
            .prepare('INSERT OR REPLACE INTO document_texts (doc_asn, full_text, search_text) VALUES (?, ?, ?)')
            .run(asn, stored, foldForSearch(stored));
    }

    async getDocumentText(asn: number): Promise<string | null> {
        const row = this.conn().prepare('SELECT full_text FROM document_texts WHERE doc_asn = ?').get(asn) as
            | { full_text: string }
            | undefined;
        return row?.full_text ?? null;
    }

    async listDocumentsWithoutText(): Promise<DmsDocument[]> {
        const rows = this.conn()
            .prepare('SELECT * FROM documents WHERE deleted_at IS NULL AND asn NOT IN (SELECT doc_asn FROM document_texts) ORDER BY asn DESC')
            .all() as DocRow[];
        return rows.map(rowToDmsDoc);
    }

    async listEmptyTexts(): Promise<Set<number>> {
        const rows = this.conn().prepare("SELECT doc_asn FROM document_texts WHERE full_text = ''").all() as Array<{ doc_asn: number }>;
        return new Set(rows.map((r) => r.doc_asn));
    }

    async updateDocumentMetadata(asn: number, patch: DocumentMetadataPatch): Promise<DmsDocument | null> {
        const db = this.conn();
        const existing = await this.getDocumentByAsn(asn);
        if (!existing) {
            return null;
        }
        const nextType = patch.docType ?? existing.docType;
        const nextSender = patch.correspondent?.trim() || existing.correspondent;
        const nextTags = patch.tags ?? existing.tags;
        const nextPath = patch.storagePath ?? existing.storagePath;

        db.prepare(
            `UPDATE documents SET doc_type = ?, correspondent = ?, tags_json = ?, storage_path = ?,
                doc_date = ?, currency = ?, amount_minor = ?, guessed = ?, payment_status = ?, paid_on = ?, payment_file_on = ? WHERE asn = ?`,
        ).run(
            nextType,
            nextSender,
            JSON.stringify(nextTags),
            nextPath,
            patch.date ?? existing.date,
            patch.currency ?? existing.currency,
            (patch.amountMinor ?? existing.amountMinor).toString(),
            (patch.guessed ?? existing.guessed)?.join(',') ?? null,
            (patch.paymentStatus === undefined ? existing.paymentStatus : patch.paymentStatus) ?? null,
            (patch.paidOn === undefined ? existing.paidOn : patch.paidOn) ?? null,
            (patch.paymentFileOn === undefined ? existing.paymentFileOn : patch.paymentFileOn) ?? null,
            asn,
        );

        return this.getDocumentByAsn(asn);
    }

    async listCategoryCounts(): Promise<Record<string, number>> {
        const db = this.conn();
        const rows = db
            .prepare('SELECT doc_type, COUNT(*) AS cnt FROM documents WHERE deleted_at IS NULL GROUP BY doc_type')
            .all() as Array<{ doc_type: string; cnt: number }>;
        const counts: Record<string, number> = {};
        for (const r of rows) {
            counts[r.doc_type] = r.cnt;
        }
        return counts;
    }

    async getDocumentByAsn(asn: number): Promise<DmsDocument | null> {
        const db = this.conn();
        const row = db.prepare('SELECT * FROM documents WHERE asn = ? AND deleted_at IS NULL').get(asn) as DocRow | undefined;
        return row ? rowToDmsDoc(row) : null;
    }

    async saveLinks(links: readonly DmsTransactionLink[]): Promise<void> {
        const db = this.conn();
        const stmt = db.prepare(
            `INSERT INTO document_transaction_links (doc_asn, bank_id, tx_ref, strategy, confidence)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (doc_asn, tx_ref) DO UPDATE SET
               strategy = excluded.strategy,
               confidence = excluded.confidence`,
        );

        for (const link of links) {
            stmt.run(link.asn, link.transaction.bankId, link.txRef, link.strategy, link.confidence);
        }
    }

    async removeLinks(asn: number): Promise<void> {
        this.conn().prepare('DELETE FROM document_transaction_links WHERE doc_asn = ?').run(asn);
    }

    async listLinks(): Promise<StoredLink[]> {
        const db = this.conn();
        const rows = db
            .prepare('SELECT doc_asn, bank_id, tx_ref, strategy, confidence FROM document_transaction_links ORDER BY doc_asn ASC')
            .all() as Array<{
            doc_asn: number;
            bank_id: string;
            tx_ref: string;
            strategy: string;
            confidence: string;
        }>;

        return rows.map((r) => ({
            asn: r.doc_asn,
            bankId: r.bank_id as BankId,
            txRef: r.tx_ref,
            strategy: r.strategy as 'EXACT_QRR' | 'AMOUNT_DATE',
            confidence: r.confidence,
        }));
    }

    async upsertInvoiceDecisions(
        invoices: readonly ExtractedInvoice[],
        decisions: readonly InvoiceDecision[],
    ): Promise<void> {
        const db = this.conn();
        const byId = new Map(invoices.map((i) => [i.id, i]));
        const stmt = db.prepare(
            `INSERT INTO invoice_decisions (
                invoice_id, invoice_number, vendor_uid, iban, currency, total_minor, decision, reason, reread_required,
                unchecked, register_status, register_name
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (invoice_id) DO NOTHING`,
        );

        for (const d of decisions) {
            const inv = byId.get(d.invoiceId);
            if (!inv) {
                continue;
            }
            stmt.run(
                inv.id,
                inv.invoiceNumber,
                inv.vendorUid,
                inv.iban,
                inv.currency,
                inv.totalMinor.toString(),
                d.decision,
                d.reason,
                d.rereadRequired ? 1 : 0,
                (d.unchecked ?? []).join(','),
                d.registerStatus ?? null,
                d.registerName ?? null,
            );
        }
    }

    async listInvoiceDecisions(): Promise<StoredInvoiceCheck[]> {
        const db = this.conn();
        const rows = db
            .prepare('SELECT * FROM invoice_decisions ORDER BY invoice_id ASC')
            .all() as Array<{
            invoice_id: string;
            invoice_number: string;
            vendor_uid: string | null;
            iban: string;
            currency: string;
            total_minor: string;
            decision: string;
            reason: string;
            reread_required: number;
            unchecked: string;
            register_status: string | null;
            register_name: string | null;
        }>;

        const trashed = new Set((await this.listTrash()).map((d) => invoiceIdFor(d.asn)));
        return rows.filter((r) => !trashed.has(r.invoice_id)).map((r) => ({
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
            rereadRequired: r.reread_required === 1,
        }));
    }

    async updateInvoiceDecision(
        invoiceId: string,
        decision: 'PAY' | 'NOT_PAY',
        reason?: TriageReason,
    ): Promise<StoredInvoiceCheck | null> {
        const db = this.conn();
        const nextReason: TriageReason = reason ?? (decision === 'PAY' ? 'OK' : 'BLACKLISTED');
        const res = db
            .prepare(
                'UPDATE invoice_decisions SET decision = ?, reason = ?, reread_required = 0 WHERE invoice_id = ?',
            )
            .run(decision, nextReason, invoiceId);
        if (Number(res.changes) === 0) {
            return null;
        }
        const all = await this.listInvoiceDecisions();
        return all.find((x) => x.invoiceId === invoiceId) ?? null;
    }

    async listPolicies(): Promise<InsurancePolicy[]> {
        const rows = this.conn()
            .prepare('SELECT * FROM insurance_policies ORDER BY cancel_by IS NULL, cancel_by, insurer, id')
            .all() as unknown as PolicyRow[];
        return rows.map((r) => ({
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
            endDate: r.end_date,
            cancelBy: r.cancel_by,
            items: itemsFromText(r.items),
        }));
    }

    async savePolicy(p: InsurancePolicy): Promise<void> {
        this.conn()
            .prepare(
                `INSERT OR REPLACE INTO insurance_policies (
                    id, doc_asn, kind, insurer, policy_number, coverage, currency,
                    deductible_minor, premium_minor, premium_period, end_date, cancel_by, items, person
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                p.id, p.docAsn, p.kind, p.insurer, p.policyNumber, p.coverage, p.currency,
                p.deductibleMinor?.toString() ?? null, p.premiumMinor?.toString() ?? null, p.premiumPeriod, p.endDate, p.cancelBy,
                itemsToText(p.items), p.person,
            );
    }

    async deletePolicy(id: string): Promise<boolean> {
        const db = this.conn();
        db.prepare('UPDATE policy_documents SET policy_id = NULL WHERE policy_id = ?').run(id);
        return Number(db.prepare('DELETE FROM insurance_policies WHERE id = ?').run(id).changes) > 0;
    }

    async savePolicyDocument(asn: number, policyId: string | null): Promise<void> {
        this.conn().prepare('INSERT OR REPLACE INTO policy_documents (doc_asn, policy_id) VALUES (?, ?)').run(asn, policyId);
    }

    async listPolicyDocuments(): Promise<Array<{ asn: number; policyId: string | null }>> {
        const rows = this.conn().prepare('SELECT doc_asn, policy_id FROM policy_documents ORDER BY doc_asn').all() as unknown as Array<{
            doc_asn: number;
            policy_id: string | null;
        }>;
        return rows.map((r) => ({ asn: r.doc_asn, policyId: r.policy_id }));
    }

    async recordAudit(entry: RepositoryAuditEntry): Promise<void> {
        const db = this.conn();
        // Locks the database, so two processes cannot both follow the same entry.
        db.exec('BEGIN IMMEDIATE');
        try {
            const last = db.prepare('SELECT entry_no, hash FROM audit_entries ORDER BY entry_no DESC LIMIT 1').get() as
                | { entry_no: number; hash: string }
                | undefined;
            const e = nextAuditEntry(last ? { entryNo: last.entry_no, hash: last.hash } : null, entry);
            db.prepare(
                'INSERT INTO audit_entries (entry_no, recorded_at, actor_type, action, entity_type, details, hash) VALUES (?, ?, ?, ?, ?, ?, ?)',
            ).run(e.entryNo, e.recordedAt, e.actorType, e.action, e.entityType, e.details, e.hash);
            db.exec('COMMIT');
        } catch (err) {
            db.exec('ROLLBACK');
            throw err;
        }
    }

    async listAuditEntries(): Promise<AuditEntry[]> {
        const rows = this.conn().prepare('SELECT * FROM audit_entries ORDER BY entry_no').all() as unknown as AuditRow[];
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
        this.conn().prepare('VACUUM INTO ?').run(path);
        const copy = new DatabaseSync(path, { readOnly: true });
        try {
            const row = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
            if (row.integrity_check !== 'ok') throw new Error(`The database copy is damaged: ${row.integrity_check}`);
        } finally {
            copy.close();
        }
    }

    async close(): Promise<void> {
        if (this.db) {
            this.db.close();
            this.db = null;
        }
    }
}

interface DocRow {
    asn: number;
    sha256: string;
    doc_date: string;
    doc_type: string;
    correspondent: string;
    currency: string;
    amount_minor: string;
    qrr_reference: string | null;
    iban: string | null;
    tags_json: string;
    storage_path: string;
    original_path: string;
    status: string;
    excerpt?: string | null;
    deleted_at?: string | null;
    guessed?: string | null;
    payment_status?: string | null;
    paid_on?: string | null;
    payment_file_on?: string | null;
}

function rowToDmsDoc(row: DocRow): DmsDocument {
    return {
        asn: row.asn,
        sha256: row.sha256,
        date: row.doc_date,
        docType: row.doc_type as DmsDocType,
        correspondent: row.correspondent,
        currency: row.currency as Currency,
        amountMinor: BigInt(row.amount_minor),
        qrrReference: row.qrr_reference,
        iban: row.iban,
        tags: JSON.parse(row.tags_json) as string[],
        storagePath: row.storage_path,
        status: row.status as DmsDocStatus,
        sourceFile: row.original_path,
        excerpt: row.excerpt ?? null,
        guessed: parseGuessed(row.guessed),
        paymentStatus: (row.payment_status ?? null) as BillStatus | null,
        paidOn: row.paid_on ?? null,
        paymentFileOn: row.payment_file_on ?? null,
    };
}
