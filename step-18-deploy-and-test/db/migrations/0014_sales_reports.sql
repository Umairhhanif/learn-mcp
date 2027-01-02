-- Durable sales reports (Workflows). One reports row per run, owned by the
-- company and the user who started it. report_parts holds one partial total
-- per page the Workflow read, keyed by (org_id, run_id, page), so a retried
-- page replaces its own part instead of adding a second one.
--
-- Both tables carry org_id and sit under the same row-level security as the
-- rest of the business data. The server records and updates them; it never
-- removes a report or a part.

CREATE TABLE IF NOT EXISTS reports (
  org_id text NOT NULL,
  run_id text NOT NULL,
  user_id text NOT NULL,
  request_id text NOT NULL,
  year integer NOT NULL CHECK (year >= 2000 AND year <= 2100),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN (
      'queued', 'running', 'awaiting_approval', 'published',
      'refused', 'expired', 'failed'
    )),
  current_step text NOT NULL DEFAULT 'queued',
  pages_done integer NOT NULL DEFAULT 0 CHECK (pages_done >= 0),
  error text,
  refused_reason text,
  approved_by text,
  published_at timestamptz,
  report jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, run_id),
  CHECK (trim(org_id) <> ''),
  CHECK (trim(run_id) <> ''),
  CHECK (trim(user_id) <> ''),
  CHECK (trim(request_id) <> '')
);

CREATE INDEX IF NOT EXISTS reports_org_user_created_idx
  ON reports (org_id, user_id, created_at DESC);

ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON reports TO sales_connector;
REVOKE DELETE, TRUNCATE ON reports FROM sales_connector;

CREATE TABLE IF NOT EXISTS report_parts (
  org_id text NOT NULL,
  run_id text NOT NULL,
  page integer NOT NULL CHECK (page >= 0),
  orders_count integer NOT NULL DEFAULT 0 CHECK (orders_count >= 0),
  partial jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, run_id, page),
  FOREIGN KEY (org_id, run_id)
    REFERENCES reports (org_id, run_id) ON DELETE CASCADE
);

ALTER TABLE report_parts ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_parts FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON report_parts
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON report_parts TO sales_connector;
REVOKE DELETE, TRUNCATE ON report_parts FROM sales_connector;
