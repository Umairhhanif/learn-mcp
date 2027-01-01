-- Step 14 prompt 4: reports can cover more than one calendar year, ask the
-- user to confirm with input_required, report progress from each Workflow
-- step, and be cancelled with a clear reason.

ALTER TABLE reports ADD COLUMN IF NOT EXISTS months integer NOT NULL DEFAULT 12;
ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_months_check;
ALTER TABLE reports ADD CONSTRAINT reports_months_check
  CHECK (months >= 1 AND months <= 24);

ALTER TABLE reports ADD COLUMN IF NOT EXISTS cancelled_reason text;

ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_status_check;
ALTER TABLE reports ADD CONSTRAINT reports_status_check
  CHECK (status IN (
    'queued', 'running', 'input_required', 'awaiting_approval', 'published',
    'refused', 'expired', 'failed', 'cancelled'
  ));
