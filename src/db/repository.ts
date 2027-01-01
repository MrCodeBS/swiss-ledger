import type { AuditEntry } from '../audit/audit-log.ts';
import type { BillStatus, DmsDocType, DmsDocument, DmsTransactionLink, GuessedField } from '../dms/vault.ts';
import type { ExtractedInvoice, InvoiceDecision, RegisterStatus, TriageReason, UncheckedField } from '../domain/invoice-triage.ts';
import type { BankId, Currency, NormalizedTransaction, ParsedStatement } from '../domain/types.ts';
import type { InsurancePolicy } from '../insurance/policy.ts';

export type DocumentSort = 'newest' | 'sender' | 'category' | 'amount';

export interface DocumentSearchOptions {
    category?: string;
    sort?: DocumentSort;
    /** Only documents with a sender or date that still needs a look. */
    onlyGuessed?: boolean;
}

export interface DocumentSearchResult {
    documents: DmsDocument[];
    totalMinor: bigint;
    /** The matching line of text, by document number. */
    snippets: Map<number, string>;
}

export interface DocumentMetadataPatch {
    docType?: DmsDocType;
    correspondent?: string;
    date?: string;
    currency?: Currency;
    amountMinor?: bigint;
    tags?: string[];
    storagePath?: string;
    guessed?: GuessedField[];
    paymentStatus?: BillStatus | null;
    paidOn?: string | null;
    paymentFileOn?: string | null;
}

export interface StoredAccount {
    bankId: BankId;
    iban: string;
    currency: Currency;
    closingBalanceMinor: bigint;
    balanceAsOf: string | null;
    balanced: boolean;
    txCount: number;
}

export interface StoredLink {
    asn: number;
    bankId: BankId;
    txRef: string;
    strategy: 'EXACT_QRR' | 'AMOUNT_DATE';
    confidence: string;
}

export interface StoredInvoiceCheck {
    invoiceId: string;
    invoiceNumber: string;
    vendorUid: string | null;
    iban: string;
    currency: Currency;
    totalMinor: bigint;
    decision: 'PAY' | 'NOT_PAY';
    reason: TriageReason;
    rereadRequired: boolean;
    unchecked: UncheckedField[];
    registerStatus: RegisterStatus | null;
    registerName: string | null;
}

export interface DocumentInsertResult {
    insertedCount: number;
    duplicatesSkipped: number;
    /** Always contains every document, including those already stored. */
    documents: DmsDocument[];
    /** Numbers of documents that were in the trash and are back. */
    restored: number[];
}

export interface TrashedDocument extends DmsDocument {
    deletedAt: string;
}

export interface StatementUpsertResult {
    duplicate: boolean;
    insertedTransactions: number;
}

export interface RepositoryAuditEntry {
    actorType: 'user' | 'worker' | 'mcp_client';
    action: string;
    entityType: string;
    metadata?: Record<string, unknown>;
}

export interface VaultRepository {
    init(): Promise<void>;
    isEmpty(): Promise<boolean>;
    upsertStatement(statement: ParsedStatement, balanced: boolean): Promise<StatementUpsertResult>;
    listAccounts(): Promise<StoredAccount[]>;
    listTransactions(): Promise<NormalizedTransaction[]>;
    /** Takes entries out of an account, together with their links to documents. */
    deleteTransactions(iban: string, refs: readonly string[]): Promise<void>;
    insertDocuments(docs: readonly DmsDocument[]): Promise<DocumentInsertResult>;
    searchDocuments(query: string, options?: DocumentSearchOptions): Promise<DocumentSearchResult>;
    getDocumentByAsn(asn: number): Promise<DmsDocument | null>;
    updateDocumentMetadata(asn: number, patch: DocumentMetadataPatch): Promise<DmsDocument | null>;
    /** Hides the document from everything except listTrash. */
    trashDocument(asn: number): Promise<boolean>;
    restoreDocument(asn: number): Promise<DmsDocument | null>;
    /** Most recently deleted first. */
    listTrash(): Promise<TrashedDocument[]>;
    /** Forgets a document in the trash for good. Its number is not used again. */
    deleteTrashedDocument(asn: number): Promise<boolean>;
    saveDocumentText(asn: number, text: string): Promise<void>;
    /** Null when the document has not been read yet. */
    getDocumentText(asn: number): Promise<string | null>;
    listDocumentsWithoutText(): Promise<DmsDocument[]>;
    /** Numbers of the documents that were read without finding any text. */
    listEmptyTexts(): Promise<Set<number>>;
    listCategoryCounts(): Promise<Record<string, number>>;
    saveLinks(links: readonly DmsTransactionLink[]): Promise<void>;
    removeLinks(asn: number): Promise<void>;
    listLinks(): Promise<StoredLink[]>;
    upsertInvoiceDecisions(invoices: readonly ExtractedInvoice[], decisions: readonly InvoiceDecision[]): Promise<void>;
    listInvoiceDecisions(): Promise<StoredInvoiceCheck[]>;
    updateInvoiceDecision(invoiceId: string, decision: 'PAY' | 'NOT_PAY', reason?: TriageReason): Promise<StoredInvoiceCheck | null>;
    /** The next cancel-by date first; policies without one last. */
    listPolicies(): Promise<InsurancePolicy[]>;
    savePolicy(policy: InsurancePolicy): Promise<void>;
    /** Its documents stay marked as looked at. */
    deletePolicy(id: string): Promise<boolean>;
    /** Notes which policy a document belongs to. Null means none, so it is not suggested again. */
    savePolicyDocument(asn: number, policyId: string | null): Promise<void>;
    listPolicyDocuments(): Promise<Array<{ asn: number; policyId: string | null }>>;
    recordAudit(entry: RepositoryAuditEntry): Promise<void>;
    /** Oldest first. */
    listAuditEntries(): Promise<AuditEntry[]>;
    readonly backupExtension: 'sqlite' | 'dump';
    /** Writes a complete, checked copy of the database to a new file, also while the app is in use. */
    backupTo(path: string): Promise<void>;
    close(): Promise<void>;
}
