import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  answerBusinessQuestion,
  AnswerBusinessQuestionInputSchema,
  compareDesigns,
  createOrder,
  CreateOrderInputSchema,
  describeSchema,
  OrderInputError,
  type SalesRow,
} from "../src/db/sales";
import { createServer } from "../src/index";
import { createTestDatabase, setTenant, type TestDatabase } from "./helpers/test-db";
import { connectInMemory } from "./mcp-client";

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  (env as Env & { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL;
const hasTestDatabase = Boolean(testDatabaseUrl);
const describeDb = hasTestDatabase ? describe : describe.skip;

async function seedFixture(db: TestDatabase): Promise<void> {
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
  }

  await setTenant(client, "org-a");
  await client.query(
    `INSERT INTO customers
     (org_id,customer_id,customer_name,customer_email,customer_city)
     VALUES ('org-a','c2','Bilal Ahmed','bilal@example.com','Lahore')`,
  );

  // org-a January: o1 total 6, o2 total 4, both for c1; February o3 for c2.
  const orders = [
    ["org-a", "o1", "c1", "2025-01-05"],
    ["org-a", "o2", "c1", "2025-01-10"],
    ["org-a", "o3", "c2", "2025-02-01"],
    // Same keys and huge sale in another company must never leak into org-a.
    ["org-b", "o1", "c1", "2025-01-05"],
  ] as const;
  for (const [orgId, orderId, customerId, orderDate] of orders) {
    await setTenant(client, orgId);
    await client.query(
      `INSERT INTO orders (org_id,order_id,customer_id,order_date)
       VALUES ($1,$2,$3,$4::date)`,
      [orgId, orderId, customerId, orderDate],
    );
  }

  const lines = [
    ["org-a", "o1", "p1", 2, "3.00"],
    ["org-a", "o2", "p1", 1, "4.00"],
    ["org-a", "o3", "p1", 3, "3.00"],
    ["org-b", "o1", "p1", 999, "99.00"],
  ] as const;
  for (const [orgId, orderId, productId, quantity, unitPrice] of lines) {
    await setTenant(client, orgId);
    await client.query(
      `INSERT INTO order_items
       (org_id,order_id,product_id,quantity,unit_price)
       VALUES ($1,$2,$3,$4,$5::numeric)`,
      [orgId, orderId, productId, quantity, unitPrice],
    );
  }
}

describeDb("Postgres sales tools (real scratch database)", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedFixture(db);
  });

  afterAll(async () => {
    if (db) await db.drop();
  });

  const january = { from: "2025-01-01", to: "2025-01-31" };

  it("runs migrations twice without changing a fresh database", async () => {
    // createTestDatabase already applied all files. Re-run the real runner on
    // the test run's own database, not a mock or shared development branch.
    const { migrateSql } = await import("../scripts/migrate-lib.ts");
    const migrations =
      (env as Env & { TEST_SQL_MIGRATIONS?: Array<{ name: string; sql: string }> })
        .TEST_SQL_MIGRATIONS ?? [];
    const second = await migrateSql(db.client, migrations);
    expect(second.applied).toEqual([]);
    expect(second.skipped.length).toBe(migrations.length);
  });

  it("returns hand-computed monthly revenue and order counts", async () => {
    const rows = await answerBusinessQuestion(
      "org-a",
      "monthly_revenue",
      january,
      db.connectionString,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.month).toBe("2025-01");
    expect(Number(rows[0]?.revenue)).toBe(10);
    expect(rows[0]?.orders).toBe(2);
  });

  it("returns named product, customer, category, average, city and price reports", async () => {
    const connection = db.connectionString;
    const period = { from: "2025-01-01", to: "2025-01-31" };
    const topProducts = await answerBusinessQuestion(
      "org-a", "top_products", period, connection,
    );
    expect(topProducts[0]?.product_name).toBe("Coffee");
    expect(Number(topProducts[0]?.revenue)).toBe(10);
    expect(topProducts[0]?.quantity_sold).toBe(3);

    const customers = await answerBusinessQuestion(
      "org-a", "best_customers", period, connection,
    );
    expect(customers[0]?.customer_id).toBe("c1");
    expect(Number(customers[0]?.revenue)).toBe(10);
    expect(customers[0]?.order_count).toBe(2);

    const category = await answerBusinessQuestion(
      "org-a", "revenue_by_category", period, connection,
    );
    expect(category[0]?.category_name).toBe("Beverages");
    expect(Number(category[0]?.revenue)).toBe(10);

    const average = await answerBusinessQuestion(
      "org-a", "average_order_value", period, connection,
    );
    expect(Number(average[0]?.average_order_value)).toBe(5);
    expect(average[0]?.order_count).toBe(2);

    const ordersPerMonth = await answerBusinessQuestion(
      "org-a", "orders_per_month", period, connection,
    );
    expect(ordersPerMonth[0]?.order_count).toBe(2);

    const bestMonth = await answerBusinessQuestion(
      "org-a", "best_month", { from: "2025-01-01", to: "2025-12-31" }, connection,
    );
    expect(Number(bestMonth[0]?.revenue)).toBe(10); // vs February's total 9

    const repeat = await answerBusinessQuestion(
      "org-a", "repeat_customers", period, connection,
    );
    // c1 has two January orders; a one-day period would return no repetition.
    expect(repeat[0]?.customer_id).toBe("c1");
    expect(repeat[0]?.order_count).toBe(2);

    const city = await answerBusinessQuestion(
      "org-a", "sales_by_city", period, connection,
    );
    expect(city).toHaveLength(1);
    expect(city[0]?.city).toBe("Karachi");
    expect(Number(city[0]?.revenue)).toBe(10);

    const price = await answerBusinessQuestion(
      "org-a", "price_vs_sale_totals", period, connection,
    );
    expect(Number(price[0]?.sale_revenue)).toBe(10);
    expect(Number(price[0]?.catalog_revenue)).toBe(9);
    expect(Number(price[0]?.difference)).toBe(1);
  });

  it("keeps order-line unit_price as a copy when catalog price changes", async () => {
    await setTenant(db.client, "org-a");
    await db.client.query(
      "UPDATE products SET unit_price=99 WHERE org_id='org-a' AND product_id='p1'",
    );
    const rows = await answerBusinessQuestion(
      "org-a", "price_vs_sale_totals", january, db.connectionString,
    );
    expect(Number(rows[0]?.sale_revenue)).toBe(10); // paid total unchanged
    expect(Number(rows[0]?.catalog_revenue)).toBe(297); // 3 lines * 99
    expect(Number(rows[0]?.difference)).toBe(-287); // paid 10 - catalog 297
    // Leave this test's mutation isolated to its per-test-run scratch org.
    // The rest of this test verifies that actual paid revenue did not change.
  });

  it("cannot read another company's repeated keys or data", async () => {
    const rows = await answerBusinessQuestion(
      "org-a", "best_customers", undefined, db.connectionString,
    );
    expect(JSON.stringify(rows)).not.toContain("org-b");
    expect(JSON.stringify(rows)).not.toContain("99");
    const orgB = await answerBusinessQuestion(
      "org-b", "monthly_revenue", undefined, db.connectionString,
    );
    expect(Number(orgB[0]?.revenue)).toBe(98_901); // 999 * 99, not org-a
  });

  it("describes tables and keys without sample rows", async () => {
    const schema = await describeSchema(db.connectionString);
    expect(schema.tables.map((table) => table.name).sort()).toEqual(
      ["categories", "customers", "order_items", "orders", "products"].sort(),
    );
    const orderItems = schema.tables.find((table) => table.name === "order_items");
    expect(orderItems?.primaryKeys[0]?.definition).toContain("org_id");
    expect(orderItems?.foreignKeys.length).toBe(2);
    expect(JSON.stringify(schema)).not.toContain("Amina Khan");
    expect(JSON.stringify(schema)).not.toContain("Coffee");
  });

  it("compares flat and normalized designs on real source data", async () => {
    const januaryComparison = await compareDesigns(
      "org_demo", "monthly_revenue", january, db.connectionString,
    );
    expect(januaryComparison.matches).toBe(true);
    expect(januaryComparison.flatDesign.length).toBeGreaterThan(0);

    const anomaly = await compareDesigns(
      "org_demo", "sales_by_city", undefined, db.connectionString,
    );
    expect(anomaly.matches).toBe(false);
    expect(anomaly.differences.length).toBeGreaterThan(0);
  });

  it("registers only the sales tools and answers through the real MCP server", async () => {
    const client = await connectInMemory(
      createServer({ userId: "user-a", orgId: "org-a", role: "member", tier: "shared" }),
    );
    const listed = await client.rpc("tools/list");
    const tools = (listed.result?.tools ?? []) as Array<{ name: string }>;
    const names = tools.map((tool) => tool.name).sort();
    expect(names).toContain("describe_schema");
    expect(names).toContain("answer_business_question");
    expect(names).toContain("compare_designs");
    expect(names).toContain("list_orders");
    expect(names).toContain("list_recent_events");
    expect(names).toContain("get_sales_summary");
    expect(names).toContain("create_order");
    expect(names).toContain("list_company_members");
    expect(names.some((name) => name.includes("note"))).toBe(false);
    expect(names).not.toContain("create_note");
    expect(names).not.toContain("delete_note");

    const previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = db.connectionString;
    try {
      const reply = await client.rpc("tools/call", {
        name: "answer_business_question",
        arguments: {
          question: "monthly_revenue",
          period: { from: "2025-01-01", to: "2025-01-31" },
        },
      });
      const result = (reply.result ?? {}) as {
        isError?: boolean;
        structuredContent?: { rows?: SalesRow[] };
      };
      expect(result.isError).not.toBe(true);
      expect(Number(result.structuredContent?.rows?.[0]?.revenue)).toBe(10);
    } finally {
      if (previousDatabaseUrl === undefined)
        Reflect.deleteProperty(process.env, "DATABASE_URL");
      else process.env.DATABASE_URL = previousDatabaseUrl;
      await client.close();
    }
  });

  it("rejects model-written SQL, unknown questions, company ids and bad periods", () => {
    expect(
      AnswerBusinessQuestionInputSchema.safeParse({
        question: "SELECT * FROM customers", sql: "DROP TABLE orders",
      }).success,
    ).toBe(false);
    expect(
      AnswerBusinessQuestionInputSchema.safeParse({ question: "monthly_revenue", sql: "..." }).success,
    ).toBe(false);
    expect(
      AnswerBusinessQuestionInputSchema.safeParse({ question: "monthly_revenue", orgId: "org-b" }).success,
    ).toBe(false); // tenant always comes from verified auth, not tool input
    expect(
      AnswerBusinessQuestionInputSchema.safeParse({ question: "monthly_revenue", userId: "user-b" }).success,
    ).toBe(false);
    expect(
      AnswerBusinessQuestionInputSchema.safeParse({
        question: "monthly_revenue",
        period: { from: "2025-02-01", to: "2025-01-01" },
      }).success,
    ).toBe(false);
  });
});

// Input checks that need no database: they run even without TEST_DATABASE_URL.
describe("create_order validation", () => {
  it("accepts one well-formed order and rejects anything loose", () => {
    const valid = {
      customerId: "c1",
      orderDate: "2025-03-01",
      items: [{ productId: "p1", quantity: 2 }],
    };
    expect(CreateOrderInputSchema.safeParse(valid).success).toBe(true);
    // Extra fields are refused, not ignored.
    expect(
      CreateOrderInputSchema.safeParse({ ...valid, orgId: "org-b" }).success,
    ).toBe(false);
    expect(
      CreateOrderInputSchema.safeParse({ ...valid, items: [] }).success,
    ).toBe(false);
    expect(
      CreateOrderInputSchema.safeParse({ ...valid, orderDate: "01-03-2025" })
        .success,
    ).toBe(false);
    expect(
      CreateOrderInputSchema.safeParse({
        ...valid,
        items: [{ productId: "p1", quantity: 0 }],
      }).success,
    ).toBe(false);
    expect(
      CreateOrderInputSchema.safeParse({
        ...valid,
        items: [{ productId: "p1", quantity: 1.5 }],
      }).success,
    ).toBe(false);
  });

  it("rejects the same product twice before touching the database", async () => {
    await expect(
      createOrder("org-a", {
        customerId: "c1",
        orderDate: "2025-03-01",
        items: [
          { productId: "p1", quantity: 1 },
          { productId: "p1", quantity: 2 },
        ],
      }),
    ).rejects.toBeInstanceOf(OrderInputError);
  });
});

// Keep typechecking SalesRow at the test boundary.
const _rowTypeCheck: SalesRow = {};
void _rowTypeCheck;
