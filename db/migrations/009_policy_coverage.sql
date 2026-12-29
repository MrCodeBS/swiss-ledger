-- What each policy covers and excludes, as JSON. Amounts are in centimes.
ALTER TABLE insurance_policies ADD COLUMN IF NOT EXISTS items TEXT NOT NULL DEFAULT '[]';

-- The policy an insurance document belongs to. Null means it was dismissed.
CREATE TABLE IF NOT EXISTS policy_documents (
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    doc_asn INTEGER NOT NULL,
    policy_id UUID,
    PRIMARY KEY (workspace_id, doc_asn)
);
