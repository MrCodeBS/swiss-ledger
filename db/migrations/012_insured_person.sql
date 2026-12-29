-- Who a policy is for. Null when nobody has said so.
ALTER TABLE insurance_policies ADD COLUMN IF NOT EXISTS person TEXT;
