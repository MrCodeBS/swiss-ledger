-- What someone chose for a bill: OPEN, PAID, NOT_NEEDED or NOT_A_BILL.
-- Null means the app works it out from the document and the payments.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS payment_status TEXT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS paid_on TEXT;
