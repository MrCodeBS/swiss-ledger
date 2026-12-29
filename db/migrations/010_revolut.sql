-- Revolut accounts come from the statement file of the app, not from CAMT.053.
ALTER TABLE bank_connections DROP CONSTRAINT IF EXISTS bank_connections_bank_id_check;
ALTER TABLE bank_connections ADD CONSTRAINT bank_connections_bank_id_check
    CHECK (bank_id IN ('zkb', 'ubs', 'postfinance', 'raiffeisen', 'valiant', 'revolut'));
