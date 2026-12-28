CREATE TABLE IF NOT EXISTS insurance_policies (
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
);
