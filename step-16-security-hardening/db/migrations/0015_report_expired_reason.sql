-- Reason a report run expired without an approval. Refused runs use
-- refused_reason; expired runs use this column so the status tool can explain
-- why nothing was published.
ALTER TABLE reports ADD COLUMN IF NOT EXISTS expired_reason text;
