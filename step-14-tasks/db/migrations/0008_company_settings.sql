-- Per-company settings, one row per company, protected by the same
-- row-level security as the business tables. The Worker reads and updates only
-- the row for the company in its transaction; a company with no row yet gets
-- the defaults in code until its first update.

CREATE TABLE IF NOT EXISTS company_settings (
  org_id text PRIMARY KEY,
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start integer NOT NULL DEFAULT 1
    CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold numeric(14, 2) NOT NULL DEFAULT 0
    CHECK (sales_threshold >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_settings TO sales_connector;
-- A company's settings are changed, never silently dropped.
REVOKE DELETE, TRUNCATE ON company_settings FROM sales_connector;
