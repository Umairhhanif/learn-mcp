import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answerBusinessQuestion, getSalesSummary, listOrders } from "../src/db/sales";
import { forTenant } from "../src/db/tenant-db";
import { createTestDatabase, setTenant, type TestDatabase } from "./helpers/test-db";

// A data matrix (book lesson 19.12): act as one company against every table
// and every tool, and require that nothing of the other company appears.
const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  (env as Env & { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL;
const describeDb = testDatabaseUrl ? describe : describe.skip;

const TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "imports",
  "import_failures",
  "reports",
  "report_parts",
] as const;

describeDb("tenant isolation matrix", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
    // Two companies with identical keys: only the org_id tells them apart.
    for (const [orgId, name, price] of [
      ["org-a", "Company A customer", "1.00"],
      ["org-b", "Company B customer", "999.00"],
    ] as const) {
      await setTenant(db.client, orgId);
      await db.client.query(
        `INSERT INTO customers
         (org_id,customer_id,customer_name,customer_email,customer_city)
         VALUES ($1,'c1',$2,'amina@example.com','Karachi')`,
        [orgId, name],
      );
      await db.client.query(
        `INSERT INTO categories (org_id,category_id,category_name)
         VALUES ($1,'k1','Beverages')`,
        [orgId],
      );
      await db.client.query(
        `INSERT INTO products
         (org_id,product_id,product_name,category_id,unit_price)
         VALUES ($1,'p1','Coffee','k1',$2::numeric)`,
        [orgId, price],
      );
      await db.client.query(
        `INSERT INTO orders (org_id,order_id,customer_id,order_date)
         VALUES ($1,'o1','c1','2025-01-05'::date)`,
        [orgId],
      );
      await db.client.query(
        `INSERT INTO order_items
         (org_id,order_id,product_id,quantity,unit_price)
         VALUES ($1,'o1','p1',1,$2::numeric)`,
        [orgId, price],
      );
      await db.client.query(
        `INSERT INTO imports (org_id,import_id,user_id,request_id,rows_total)
         VALUES ($1,'imp1','user-1','req-1',1)`,
        [orgId],
      );
      await db.client.query(
        `INSERT INTO import_failures (org_id,import_id,row_number,reason)
         VALUES ($1,'imp1',2,'missing customer')`,
        [orgId],
      );
      await db.client.query(
        `INSERT INTO reports (org_id,run_id,user_id,request_id,year)
         VALUES ($1,'run1','user-1','req-1',2025)`,
        [orgId],
      );
      await db.client.query(
        `INSERT INTO report_parts (org_id,run_id,page,orders_count,partial)
         VALUES ($1,'run1',0,0,'{}'::jsonb)`,
        [orgId],
      );
    }
  });

  afterAll(async () => {
    if (db) await db.drop();
  });

  for (const table of TABLES) {
    it(`hides another company's rows in ${table}`, async () => {
      const rows = await forTenant(
        "org-b",
        async (client) => {
          // The scratch database's owner is a neon_superuser with BYPASSRLS,
          // so the policies only apply as the role the Worker really uses.
          await client.query("SET LOCAL ROLE sales_connector");
          return (
            await client.query<{ org_id: string }>(
              `SELECT org_id FROM ${table}`, // table name comes from this test's list
            )
          ).rows;
        },
        db.connectionString,
      );
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.org_id === "org-b")).toBe(true);
    });
  }

  it("answers every tool with this company's data only", async () => {
    const replies = [
      await listOrders("org-b", { limit: 50 }, db.connectionString),
      await getSalesSummary("org-b", { groupBy: "customer" }, db.connectionString),
      await answerBusinessQuestion(
        "org-b",
        "best_customers",
        undefined,
        db.connectionString,
      ),
    ];
    const text = JSON.stringify(replies);
    expect(text).not.toContain("Company A customer");
    expect(text).not.toContain("1.00");
  });

  it("cannot write another company's row even as the connector role", async () => {
    const rows = await forTenant(
      "org-b",
      async (inner) => {
        await inner.query("SET LOCAL ROLE sales_connector");
        // A failed statement aborts the transaction, so fence it in a
        // savepoint to keep reading afterwards.
        await inner.query("SAVEPOINT attempt");
        await expect(
          inner.query(
            `INSERT INTO customers
             (org_id,customer_id,customer_name,customer_email,customer_city)
             VALUES ('org-a','cx','Intruder','x@example.com','Lahore')`,
          ),
        ).rejects.toThrow(/row-level security/i);
        await inner.query("ROLLBACK TO SAVEPOINT attempt");
        // The same transaction still sees only its own company's rows.
        return (
          await inner.query<{ org_id: string }>("SELECT org_id FROM customers")
        ).rows;
      },
      db.connectionString,
    );
    expect(rows.every((row) => row.org_id === "org-b")).toBe(true);
  });
});
