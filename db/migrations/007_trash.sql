-- Documents in the trash keep their row. A number that was deleted forever is
-- noted, so that it is never given to another document.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS deleted_at TEXT;

CREATE TABLE IF NOT EXISTS deleted_documents (
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    asn INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, asn)
);
