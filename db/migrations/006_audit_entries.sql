-- Replaces audit_logs for new entries. Older rows stay there without a checksum.
-- details is TEXT because JSONB would reorder it and break the checksum.
CREATE TABLE IF NOT EXISTS audit_entries (
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    entry_no INTEGER NOT NULL,
    recorded_at TEXT NOT NULL,
    actor_type TEXT NOT NULL,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    details TEXT NOT NULL,
    hash TEXT NOT NULL,
    PRIMARY KEY (workspace_id, entry_no)
);
