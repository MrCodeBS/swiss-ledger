-- The details of a document that are only guesses, such as "sender,date".
-- Null means the document is older than this column and was not looked at yet.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS guessed TEXT;
