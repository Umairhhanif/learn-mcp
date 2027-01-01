import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createOrder,
  getSalesSummary,
  listOrders,
  OrderInputError,
} from "../src/db/sales";
import { forTenant } from "../src/db/tenant-db";
import {
  createTestDatabase,
  setTenant,
  type TestDatabase,
} from "./helpers/test-db";

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  (env as Env & { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL;
const describeDb = testDatabaseUrl ? describe : describe.skip;

// Every business table that carries org_id and a tenant_isolation policy,
// including the newer tenants, settings, policy and outbox tables.
const TABLES = [
  "tenants",
  "company_settings",
  "policy_documents",
  "policy_passages",
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "imports",
  "import_failures",
  "reports",
  "report_parts",
  "event_outbox",
];

describeDb("production data rules (real scratch database)", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
    const { client } = db;
    for (const orgId of ["org-a", "org-b"]) {
      await setTenant(client, orgId);
      await client.query(
        `INSERT INTO customers
         (org_id,customer_id,customer_name,customer_email,customer_city)
         VALUES ($1,'c1','Amina Khan','amina@example.com','Karachi')`,
        [orgId],
      );
      await client.query(
        `INSERT INTO categories (org_id,category_id,category_name)
         VALUES ($1,'k1','Beverages')`,
        [orgId],
      );
      await client.query(
        `INSERT INTO products
         (org_id,product_id,product_name,category_id,unit_price)
         VALUES ($1,'p1','Coffee','k1',3.00)`,
        [orgId],
      );
      for (const [id, day] of [
        ["o1", "2025-01-05"],
        ["o2", "2025-01-10"],
        ["o3", "2025-02-01"],
      ] as const) {
        await client.query(
          `INSERT INTO orders (org_id,order_id,customer_id,order_date)
           VALUES ($1,$2,'c1',$3::date)`,
          [orgId, id, day],
        );
        await client.query(
          `INSERT INTO order_items
           (org_id,order_id,product_id,quantity,unit_price)
           VALUES ($1,$2,'p1',2,3.00)`,
          [orgId, id],
        );
      }
    }
    // A customer that exists only for org-b, to compare against a made-up id.
    await setTenant(client, "org-b");
    await client.query(
      `INSERT INTO customers
       (org_id,customer_id,customer_name,customer_email,customer_city)
       VALUES ('org-b','only-b','B Only','only-b@example.com','Lahore')`,
    );
  });

  afterAll(async () => {
    if (db) await db.drop();
  });

  it("forces row-level security on every business table", async () => {
    const { rows } = await db.client.query<{
      relname: string;
      enabled: boolean;
      forced: boolean;
      policies: number;
    }>(
      `SELECT c.relname, c.relrowsecurity AS enabled,
         c.relforcerowsecurity AS forced,
         (SELECT count(*)::int FROM pg_policies p
          WHERE p.schemaname='public' AND p.tablename=c.relname) AS policies
       FROM pg_class c
       JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' AND c.relname = ANY($1::text[])`,
      [TABLES],
    );
    expect(rows).toHaveLength(TABLES.length);
    for (const row of rows) {
      expect(row.enabled, row.relname).toBe(true);
      expect(row.forced, row.relname).toBe(true);
      expect(row.policies, row.relname).toBeGreaterThan(0);
    }
  });

  it("gives the connector role no way past the policies", async () => {
    const { rows } = await db.client.query<{
      bypass: boolean;
      truncate: boolean;
      insert: boolean;
      create: boolean;
    }>(
      `SELECT r.rolbypassrls AS bypass,
         has_table_privilege('sales_connector','orders','TRUNCATE') AS truncate,
         has_table_privilege('sales_connector','orders','INSERT') AS "insert",
         has_schema_privilege('sales_connector','public','CREATE') AS "create"
       FROM pg_roles r WHERE r.rolname='sales_connector'`,
    );
    // No BYPASSRLS, no TRUNCATE, no schema changes; business reads and writes yes.
    expect(rows[0]).toEqual({
      bypass: false,
      truncate: false,
      insert: true,
      create: false,
    });
  });

  it("fails closed when no company is set", async () => {
    // A fresh connection: no transaction, so no app.tenant_id.
    const client = new Client({ connectionString: db.connectionString });
    client.on("error", () => undefined);
    await client.connect();
    try {
      // The owner bypasses the policies in Neon; test as the Worker's role.
      await client.query("SET ROLE sales_connector");
      const { rows } = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM orders",
      );
      expect(rows[0]?.n).toBe(0);
      await expect(
        client.query(
          `INSERT INTO customers
           (org_id,customer_id,customer_name,customer_email,customer_city)
           VALUES ('org-a','c9','X','x@example.com','Lahore')`,
        ),
      ).rejects.toThrow(/row-level security/i);
    } finally {
      await client.end();
    }
  });

  it("lets compare_designs read only its own company's staging flat rows", async () => {
    const client = new Client({ connectionString: db.connectionString });
    client.on("error", () => undefined);
    await client.connect();
    try {
      await client.query("SET ROLE sales_connector");
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        "org_demo",
      ]);
      const own = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM staging.flat_sales_1nf",
      );
      expect(own.rows[0]?.n).toBeGreaterThan(0);
      await client.query("ROLLBACK");

      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        "org-a",
      ]);
      const other = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM staging.flat_sales_1nf",
      );
      expect(other.rows[0]?.n).toBe(0);
      await client.query("ROLLBACK");

      await expect(
        client.query("SELECT count(*) FROM staging.flat_sales"),
      ).rejects.toThrow(/permission denied/i);
    } finally {
      await client.end();
    }
  });

  it("pages orders with a cursor, never repeating or skipping a row", async () => {
    const first = await listOrders(
      "org-a",
      { limit: 2 },
      db.connectionString,
    );
    expect(first.orders).toHaveLength(2);
    expect(first.orders.map((row) => row.order_id)).toEqual(["o3", "o2"]);
    expect(first.nextCursor).not.toBeNull();

    const second = await listOrders(
      "org-a",
      { limit: 2, cursor: first.nextCursor! },
      db.connectionString,
    );
    expect(second.orders.map((row) => row.order_id)).toEqual(["o1"]);
    expect(second.nextCursor).toBeNull();
  });

  it("filters orders by date range, customer and product", async () => {
    const january = await listOrders(
      "org-a",
      { from: "2025-01-01", to: "2025-01-31" },
      db.connectionString,
    );
    expect(january.orders.map((row) => row.order_id)).toEqual(["o2", "o1"]);

    const byCustomer = await listOrders(
      "org-a",
      { customerId: "c1" },
      db.connectionString,
    );
    expect(byCustomer.orders).toHaveLength(3);

    const byProduct = await listOrders(
      "org-a",
      { productId: "p1" },
      db.connectionString,
    );
    expect(byProduct.orders).toHaveLength(3);

    const unknown = await listOrders(
      "org-a",
      { customerId: "no-such-customer" },
      db.connectionString,
    );
    expect(unknown.orders).toHaveLength(0);
    expect(unknown.nextCursor).toBeNull();
  });

  it("answers 'not found' the same for a missing row and another company's", async () => {
    const attempt = (customerId: string) =>
      createOrder(
        "org-a",
        {
          customerId,
          orderDate: "2025-03-01",
          items: [{ productId: "p1", quantity: 1 }],
        },
        db.connectionString,
      ).catch((error: Error) => error.message);

    // only-b exists, but for org-b. The policy hides it, so org-a sees exactly
    // what it sees for an id that was never created: no "you don't have access".
    expect(await attempt("only-b")).toBe(
      'Unknown customer "only-b". Ask for the customer list first.',
    );
    expect(await attempt("never-existed")).toBe(
      'Unknown customer "never-existed". Ask for the customer list first.',
    );
  });

  it("cannot reach a SECURITY DEFINER function, a plain view or a materialized view", async () => {
    const definerFunctions = await db.client.query<{ name: string }>(
      `SELECT p.oid::regprocedure::text AS name
       FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
       WHERE n.nspname='public' AND p.prosecdef
         AND has_function_privilege('sales_connector', p.oid, 'EXECUTE')`,
    );
    expect(definerFunctions.rows).toEqual([]);

    const openViews = await db.client.query<{ relname: string }>(
      `SELECT c.relname
       FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' AND c.relkind IN ('v','m')
         AND has_table_privilege('sales_connector', c.oid, 'SELECT')
         AND (c.relkind='m'
           OR NOT coalesce('security_invoker=true' = ANY(c.reloptions), false))`,
    );
    expect(openViews.rows).toEqual([]);
  });

  it("summarizes months for this company only", async () => {
    const summary = await getSalesSummary(
      "org-a",
      { groupBy: "month" },
      db.connectionString,
    );
    expect(summary.rows.map((row) => row.month)).toEqual(["2025-01", "2025-02"]);
    expect(Number(summary.rows[0]?.revenue)).toBe(12);
  });

  it("writes an order and its lines together, at the catalog price", async () => {
    const created = await createOrder(
      "org-a",
      {
        customerId: "c1",
        orderDate: "2025-03-01",
        items: [{ productId: "p1", quantity: 4 }],
      },
      db.connectionString,
    );
    expect(created.total).toBe(12); // 4 * 3.00

    const stored = await forTenant(
      "org-a",
      async (client) => {
        const items = await client.query<{ quantity: number; unit_price: string }>(
          `SELECT quantity, unit_price FROM order_items
           WHERE org_id=$1 AND order_id=$2`,
          ["org-a", created.orderId],
        );
        return items.rows;
      },
      db.connectionString,
    );
    expect(stored).toEqual([{ quantity: 4, unit_price: "3.00" }]);
  });

  it("rolls the whole order back when one line is invalid", async () => {
    const before = await listOrders("org-a", { limit: 100 }, db.connectionString);
    await expect(
      createOrder(
        "org-a",
        {
          customerId: "c1",
          orderDate: "2025-03-02",
          items: [
            { productId: "p1", quantity: 1 },
            { productId: "no-such-product", quantity: 1 },
          ],
        },
        db.connectionString,
      ),
    ).rejects.toBeInstanceOf(OrderInputError);

    const after = await listOrders("org-a", { limit: 100 }, db.connectionString);
    expect(after.orders).toHaveLength(before.orders.length);
  });
});
