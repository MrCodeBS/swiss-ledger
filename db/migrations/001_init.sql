CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE workspaces (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    base_currency CHAR(3) NOT NULL DEFAULT 'CHF',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    oidc_subject TEXT UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'accountant', 'member')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, user_id)
);

CREATE TABLE bank_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    bank_id TEXT NOT NULL CHECK (bank_id IN ('zkb', 'ubs', 'postfinance', 'raiffeisen', 'valiant')),
    connector_type TEXT NOT NULL CHECK (connector_type IN ('camt053_folder', 'imap_alert', 'six_blink_sandbox', 'ebics')),
    label TEXT NOT NULL,
    statement_ready_flag BOOLEAN NOT NULL DEFAULT FALSE,
    last_synced_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE bank_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    bank_connection_id UUID NOT NULL REFERENCES bank_connections(id) ON DELETE CASCADE,
    iban TEXT NOT NULL,
    currency CHAR(3) NOT NULL CHECK (currency IN ('CHF', 'EUR', 'USD')),
    label TEXT NOT NULL,
    -- Stored in minor units (Rappen / cents) to match COMP-3 fixed-point arithmetic.
    current_balance_minor BIGINT NOT NULL DEFAULT 0,
    balance_as_of DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, iban, currency)
);

CREATE TABLE ingestion_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    bank_connection_id UUID REFERENCES bank_connections(id) ON DELETE SET NULL,
    source_type TEXT NOT NULL CHECK (source_type IN ('camt053_xml', 'bank_csv', 'imap_alert', 'document_upload')),
    source_name TEXT NOT NULL,
    file_sha256 CHAR(64),
    imap_message_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'processed', 'duplicate', 'failed')),
    entries_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, file_sha256),
    UNIQUE (workspace_id, imap_message_id)
);

CREATE TABLE categories (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    parent_id UUID REFERENCES categories(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('expense', 'income', 'transfer')),
    UNIQUE (workspace_id, name)
);

CREATE TABLE transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    bank_account_id UUID NOT NULL REFERENCES bank_accounts(id) ON DELETE CASCADE,
    ingestion_job_id UUID REFERENCES ingestion_jobs(id) ON DELETE SET NULL,
    category_id UUID REFERENCES categories(id) ON DELETE SET NULL,
    reconciled_from_id UUID REFERENCES transactions(id) ON DELETE SET NULL,
    booking_status TEXT NOT NULL CHECK (booking_status IN ('PENDING', 'BOOKED')),
    credit_debit TEXT NOT NULL CHECK (credit_debit IN ('CRDT', 'DBIT')),
    currency CHAR(3) NOT NULL CHECK (currency IN ('CHF', 'EUR', 'USD')),
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    booking_date DATE NOT NULL,
    value_date DATE,
    acct_svcr_ref TEXT NOT NULL,
    ntry_ref TEXT,
    counterparty_name TEXT,
    counterparty_iban TEXT,
    qr_reference TEXT,
    qr_reference_type TEXT CHECK (qr_reference_type IN ('QRR', 'SCOR')),
    qr_reference_valid BOOLEAN,
    remittance_info TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (bank_account_id, acct_svcr_ref)
);

CREATE TABLE ledger_entries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    transaction_id UUID NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    account_code TEXT NOT NULL,
    signed_amount_minor BIGINT NOT NULL,
    currency CHAR(3) NOT NULL CHECK (currency IN ('CHF', 'EUR', 'USD')),
    verified_by_cobol BOOLEAN NOT NULL DEFAULT FALSE,
    posted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE budgets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    category_id UUID NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    period_month CHAR(7) NOT NULL,
    limit_minor BIGINT NOT NULL CHECK (limit_minor > 0),
    currency CHAR(3) NOT NULL DEFAULT 'CHF',
    UNIQUE (workspace_id, category_id, period_month)
);

CREATE TABLE correspondents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    iban TEXT,
    UNIQUE (workspace_id, name)
);

CREATE TABLE document_types (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    UNIQUE (workspace_id, name)
);

CREATE TABLE documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    correspondent_id UUID REFERENCES correspondents(id) ON DELETE SET NULL,
    document_type_id UUID REFERENCES document_types(id) ON DELETE SET NULL,
    asn INTEGER NOT NULL,
    title TEXT NOT NULL,
    original_filename TEXT NOT NULL,
    original_path TEXT NOT NULL,
    archive_pdfa_path TEXT,
    file_sha256 CHAR(64) NOT NULL,
    ocr_text TEXT,
    qr_iban TEXT,
    qr_reference TEXT,
    qr_amount_minor BIGINT,
    qr_currency CHAR(3),
    due_date DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, asn),
    UNIQUE (workspace_id, file_sha256)
);

CREATE TABLE tags (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    color TEXT,
    UNIQUE (workspace_id, name)
);

CREATE TABLE document_tags (
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    tag_id UUID NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (document_id, tag_id)
);

CREATE TABLE document_transaction_links (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    transaction_id UUID NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    match_strategy TEXT NOT NULL CHECK (match_strategy IN ('exact_qr', 'iban_amount_date', 'fuzzy', 'manual')),
    confidence NUMERIC(4, 3) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    review_status TEXT NOT NULL CHECK (review_status IN ('auto_confirmed', 'needs_review', 'confirmed', 'rejected')),
    confirmed_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (document_id, transaction_id)
);

CREATE TABLE audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'worker', 'mcp_client')),
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id UUID,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_transactions_ws_date ON transactions (workspace_id, booking_date DESC);
CREATE INDEX idx_transactions_qr_ref ON transactions (workspace_id, qr_reference) WHERE qr_reference IS NOT NULL;
CREATE INDEX idx_transactions_pending ON transactions (workspace_id, bank_account_id) WHERE booking_status = 'PENDING';
CREATE INDEX idx_documents_qr_ref ON documents (workspace_id, qr_reference) WHERE qr_reference IS NOT NULL;
CREATE INDEX idx_audit_logs_ws_created ON audit_logs (workspace_id, created_at DESC);
