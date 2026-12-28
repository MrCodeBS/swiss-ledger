CREATE TABLE IF NOT EXISTS invoice_decisions (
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
);
