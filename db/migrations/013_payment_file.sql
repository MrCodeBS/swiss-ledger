-- When a bill was last put into a payment file for e-banking.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS payment_file_on TEXT;
