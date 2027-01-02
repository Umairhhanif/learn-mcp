-- Step 15 prompt 4: emit events from the same transaction as the business
-- change (the transactional outbox), and configure the monthly sales
-- threshold that emits sales.threshold_reached.

-- Month-to-date sales total (PKR) at which the company receives
-- sales.threshold_reached. 0 means no threshold is configured.
ALTER TABLE company_settings
  ADD COLUMN IF NOT EXISTS monthly_sales_threshold numeric(14, 2)
    NOT NULL DEFAULT 0;
ALTER TABLE company_settings
  DROP CONSTRAINT IF EXISTS company_settings_monthly_sales_threshold_check;
ALTER TABLE company_settings
  ADD CONSTRAINT company_settings_monthly_sales_threshold_check
  CHECK (monthly_sales_threshold >= 0);

-- One row per event occurrence, written in the same transaction as the order
-- or threshold check that caused it. A rolled-back business change rolls its
-- event away too; a committed row survives a queue send failure. The queue
-- publisher marks enqueued_at only after the message is accepted, so pending
-- rows (enqueued_at IS NULL) can always be retried. Primary key (org_id,
-- event_id) also makes event IDs idempotent per company: the threshold event
-- for a month and threshold value can be inserted once even if two orders
-- race across Workers.
CREATE TABLE IF NOT EXISTS event_outbox (
  org_id text NOT NULL,
  event_id text NOT NULL,
  event_name text NOT NULL CHECK (event_name IN (
    'order.created',
    'sales.threshold_reached'
  )),
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  tenant_user_id text NOT NULL CHECK (trim(tenant_user_id) <> ''),
  request_id text NOT NULL CHECK (trim(request_id) <> ''),
  enqueued_at timestamptz,
  PRIMARY KEY (org_id, event_id)
);

CREATE INDEX IF NOT EXISTS event_outbox_pending_idx
  ON event_outbox (org_id, occurred_at)
  WHERE enqueued_at IS NULL;
CREATE INDEX IF NOT EXISTS event_outbox_cursor_idx
  ON event_outbox (org_id, event_name, occurred_at, event_id);

-- Same row-level security as every business table: the company must be set
-- in the transaction, so one company can never read or acknowledge another
-- company's outbox rows.
ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON event_outbox
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON event_outbox TO sales_connector;
-- Events are an append-only history plus the enqueued mark; never truncated.
REVOKE DELETE, TRUNCATE ON event_outbox FROM sales_connector;
