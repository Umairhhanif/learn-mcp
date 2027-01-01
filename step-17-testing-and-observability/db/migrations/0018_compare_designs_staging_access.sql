-- compare_designs compares company-scoped normalized tables with the flat
-- staging table it came from. The Worker connects as sales_connector, so it
-- needs to read staging.flat_sales_1nf, under the same tenant policy as every
-- public business table. Every other staging table stays unreachable.

ALTER TABLE staging.flat_sales_1nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales_1nf FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON staging.flat_sales_1nf
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT USAGE ON SCHEMA staging TO sales_connector;
REVOKE ALL ON staging.flat_sales_1nf FROM sales_connector;
GRANT SELECT ON staging.flat_sales_1nf TO sales_connector;
