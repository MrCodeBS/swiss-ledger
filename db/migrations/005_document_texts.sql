CREATE TABLE IF NOT EXISTS document_texts (
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    doc_asn INTEGER NOT NULL,
    full_text TEXT NOT NULL,
    search_text TEXT NOT NULL,
    PRIMARY KEY (workspace_id, doc_asn)
);
