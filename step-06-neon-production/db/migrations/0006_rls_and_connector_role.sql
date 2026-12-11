-- Least privilege and row-level security: the database itself keeps every
-- company's rows apart, even when a query forgets its filter.
--
-- The connector role the Worker connects as must be created here, in SQL. A
-- role made in the Neon Console, the API or `neon roles create` joins
-- neon_superuser, which has BYPASSRLS, and would skip every policy below.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sales_connector') THEN
    -- No password here: the SQL file is committed. Set it once per branch with
    -- `npm run db:connector-password`, which reads CONNECTOR_PASSWORD from
    -- your git-ignored .dev.vars.
    CREATE ROLE sales_connector LOGIN NOBYPASSRLS;
  END IF;
END $$;

-- Read and write business rows; never change the schema.
GRANT USAGE ON SCHEMA public TO sales_connector;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON customers, categories, products, orders, order_items
  TO sales_connector;
-- Row-level security does not apply to TRUNCATE, so the right must be absent.
REVOKE TRUNCATE
  ON customers, categories, products, orders, order_items
  FROM sales_connector;

-- The owner may act as the connector, which lets the tests prove what the
-- connector can and cannot do.
GRANT sales_connector TO CURRENT_USER;

-- ENABLE states the intent; FORCE makes the policies apply to the table owner
-- too. Without FORCE the owner's queries, including the seed scripts, would
-- still see every company's rows.
DO $$
DECLARE
  target text;
  tables text[] := ARRAY[
    'customers', 'categories', 'products', 'orders', 'order_items'
  ];
BEGIN
  FOREACH target IN ARRAY tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', target);
    -- One policy for every role. current_setting(..., true) is NULL when no
    -- company is set, so a comparison against org_id is never true: reads see
    -- no rows and writes are refused. That is failing closed.
    EXECUTE format(
      $policy$
        CREATE POLICY tenant_isolation ON %I
          USING (org_id = current_setting('app.tenant_id', true))
          WITH CHECK (org_id = current_setting('app.tenant_id', true))
      $policy$,
      target
    );
  END LOOP;
END $$;

-- The staging tables hold imported source data, not company-facing records.
-- The connector gets no access at all, so nothing to police there.
REVOKE ALL ON SCHEMA staging FROM sales_connector;

-- Gaps row-level security does not cover (book lesson 19.10). A SECURITY
-- DEFINER function or a view owned by the owner runs with the owner's rights,
-- which can skip the policies, so the connector may not execute or read them.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM sales_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
-- A view created later is not security_invoker by default; granting nothing by
-- default keeps the connector out of it until someone deliberately grants it,
-- and the review test then checks it is security_invoker.
