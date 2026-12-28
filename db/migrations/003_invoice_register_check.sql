ALTER TABLE invoice_decisions ADD COLUMN IF NOT EXISTS unchecked TEXT NOT NULL DEFAULT '';
ALTER TABLE invoice_decisions ADD COLUMN IF NOT EXISTS register_status TEXT;
ALTER TABLE invoice_decisions ADD COLUMN IF NOT EXISTS register_name TEXT;
