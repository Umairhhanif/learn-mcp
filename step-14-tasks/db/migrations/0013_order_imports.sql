-- Background order imports. One imports row per bulk_import_orders call and
-- one import_failures row per CSV row that could not be saved. Both carry
-- the company and sit under the same row-level security as business data.
--
-- The consumer finds an import by (org_id, import_id); the row number is the
-- spreadsheet row (header is row 1), so a retried message can use the same
-- deterministic order id and key without creating a second order.

CREATE TABLE IF NOT EXISTS imports (
  org_id text NOT NULL,
  import_id text NOT NULL,
  user_id text NOT NULL,
  request_id text NOT NULL,
  status text NOT NULL DEFAULT 'processing'
    CHECK (status IN ('processing', 'completed', 'completed_with_errors', 'refused')),
  rows_total integer NOT NULL CHECK (rows_total >= 0),
  rows_done integer NOT NULL DEFAULT 0 CHECK (rows_done >= 0),
  rows_failed integer NOT NULL DEFAULT 0 CHECK (rows_failed >= 0),
  refused_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);

CREATE INDEX IF NOT EXISTS imports_org_created_idx
  ON imports (org_id, created_at DESC);

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The server records an import and later updates its counters; it never
-- removes one.
GRANT SELECT, INSERT, UPDATE ON imports TO sales_connector;
REVOKE DELETE, TRUNCATE ON imports FROM sales_connector;

CREATE TABLE IF NOT EXISTS import_failures (
  org_id text NOT NULL,
  import_id text NOT NULL,
  row_number integer NOT NULL CHECK (row_number >= 1),
  reason text NOT NULL,
  order_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES imports (org_id, import_id) ON DELETE CASCADE
);

ALTER TABLE import_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_failures FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON import_failures
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON import_failures TO sales_connector;
REVOKE DELETE, TRUNCATE ON import_failures FROM sales_connector;
