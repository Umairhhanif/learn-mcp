-- Routing catalog: where each company's business data lives. A company with no
-- row is on the shared database; an enterprise row names the Hyperdrive
-- binding for its own database. This is configuration, not business rows, but
-- it still carries the company, so it is protected the same way: a company can
-- only ever read its own routing row.

CREATE TABLE IF NOT EXISTS tenants (
  org_id text PRIMARY KEY,
  tier text NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  database_binding text NOT NULL
);

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON tenants
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker reads its own row to route a call. It never changes routing.
GRANT SELECT ON tenants TO sales_connector;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON tenants FROM sales_connector;
