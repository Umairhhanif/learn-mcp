import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/tenant-db";
import { createServer } from "../src/index";
import {
  bulkImportOrders,
  BulkImportOrdersInputSchema,
  ImportInputError,
  parseImportCsv,
  type ImportBatchMessage,
} from "../src/order-imports";
import { connectInMemory } from "./mcp-client";
import {
  createTestDatabase,
  type TestDatabase,
} from "./helpers/test-db";

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  (env as Env & { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL;
const describeDb = testDatabaseUrl ? describe : describe.skip;

function header(columns = "order_date,customer_id,product_id,quantity") {
  return columns;
}

function csvWithRows(count: number): string {
  const lines = [header()];
  for (let index = 0; index < count; index++) {
    lines.push(`2025-01-${String((index % 28) + 1).padStart(2, "0")},c${index % 5},p${index % 3},${(index % 9) + 1}`);
  }
  return lines.join("\n");
}

describe("order import CSV checks", () => {
  it("accepts columns in any order, trims and case-folds the header, and keeps spreadsheet row numbers", () => {
    const csv = [
      "Customer_ID,Quantity,Order_Date,Product_ID",
      'c1,2,2025-01-05,p1',
      "",
      '"c2","3","2025-02-01","p2"',
    ].join("\r\n");
    const rows = parseImportCsv(csv);
    expect(rows).toEqual([
      {
        rowNumber: 2,
        orderDate: "2025-01-05",
        customerId: "c1",
        productId: "p1",
        quantity: "2",
      },
      {
        rowNumber: 4,
        orderDate: "2025-02-01",
        customerId: "c2",
        productId: "p2",
        quantity: "3",
      },
    ]);
  });

  it("rejects a wrong, missing or extra header column with the expected header in the message", () => {
    for (const bad of [
      "order_date,customer_id,product_id",
      "order_date,customer_id,product_id,quantity,company",
      "order_date,customer_id,product_id,qty",
      "order_date,order_date,product_id,quantity",
    ]) {
      expect(() => parseImportCsv(`${bad}\n2025-01-01,c1,p1,2`)).toThrow(
        ImportInputError,
      );
      expect(() => parseImportCsv(`${bad}\n2025-01-01,c1,p1,2`)).toThrow(
        /order_date,customer_id,product_id,quantity/,
      );
    }
  });

  it("rejects an empty file, a header with no rows, and a row with the wrong column count", () => {
    expect(() => parseImportCsv("   \n\n")).toThrow(/empty/i);
    expect(() => parseImportCsv(header())).toThrow(/no order rows/i);
    expect(() =>
      parseImportCsv(`${header()}\n2025-01-01,c1,p1`),
    ).toThrow(/Row 2: expected 4 columns/);
    expect(() =>
      parseImportCsv(`${header()}\n2025-01-01,c1,p1,2,extra`),
    ).toThrow(/Row 2: expected 4 columns/);
    expect(() => parseImportCsv(`${header()}\n"unclosed,c1,p1,2`)).toThrow(
      /Row 2: a quoted value is not closed/,
    );
  });

  it("rejects a CSV over 256 KB or over 5,000 data rows", () => {
    const tooBig = `${header()}\n${"a".repeat(256 * 1024)}`;
    expect(() => parseImportCsv(tooBig)).toThrow(/256 KB/);

    const overRows = csvWithRows(5_001);
    expect(() => parseImportCsv(overRows)).toThrow(/5,000/);
    expect(parseImportCsv(csvWithRows(5_000))).toHaveLength(5_000);
  });

  it("rejects a field over 128 characters", () => {
    expect(() =>
      parseImportCsv(`${header()}\n2025-01-01,${"c".repeat(129)},p1,2`),
    ).toThrow(/Row 2: customer_id is longer than 128 characters/);
  });

  it("takes only CSV text and refuses company or user ids in the tool input", () => {
    expect(
      BulkImportOrdersInputSchema.safeParse({ csv: `${header()}\n2025-01-01,c1,p1,2` })
        .success,
    ).toBe(true);
    expect(BulkImportOrdersInputSchema.safeParse({ csv: "x", orgId: "org-b" }).success).toBe(false);
    expect(BulkImportOrdersInputSchema.safeParse({ csv: "x", userId: "user-b" }).success).toBe(false);
    expect(BulkImportOrdersInputSchema.safeParse({ csv: "" }).success).toBe(false);
  });
});

describe("bulk_import_orders tool surface", () => {
  it("is registered as a write tool and returns a clear error for a bad header", async () => {
    const client = await connectInMemory(
      createServer({
        userId: "user-tool",
        orgId: "org-tool",
        role: "member",
        tier: "shared",
      }),
    );
    try {
      const listed = await client.rpc("tools/list");
      const tools = (listed.result?.tools ?? []) as Array<{
        name: string;
        annotations?: {
          readOnlyHint?: boolean;
          destructiveHint?: boolean;
          idempotentHint?: boolean;
        };
      }>;
      const tool = tools.find((entry) => entry.name === "bulk_import_orders");
      expect(tool).toBeTruthy();
      expect(tool?.annotations?.readOnlyHint).toBe(false);
      expect(tool?.annotations?.destructiveHint).toBe(false);
      expect(tool?.annotations?.idempotentHint).toBe(false);

      const reply = await client.rpc("tools/call", {
        name: "bulk_import_orders",
        arguments: { csv: "wrong,header\n1,2" },
      });
      const result = (reply.result ?? {}) as {
        isError?: boolean;
        content?: Array<{ text?: string }>;
      };
      expect(result.isError).toBe(true);
      expect(result.content?.[0]?.text).toMatch(/header must have exactly/i);
    } finally {
      await client.close();
    }
  });
});

describeDb("bulk_import_orders with a real scratch database", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(async () => {
    if (db) await db.drop();
  });

  it("records the import, queues 50-row batches with the tenant envelope, and returns at once", async () => {
    const captured: ImportBatchMessage[] = [];
    const result = await bulkImportOrders(
      { orgId: "org-a", userId: "user-a" },
      csvWithRows(120),
      {
        requestId: "req-1",
        connectionString: db.connectionString,
        sendBatches: async (messages) => {
          captured.push(...messages);
        },
      },
    );

    expect(result.importId).toMatch(/^imp_/);
    expect(result.rowsQueued).toBe(120);
    expect(result.batchesQueued).toBe(3);
    expect(captured.map((message) => message.rows.length)).toEqual([50, 50, 20]);
    expect(captured.map((message) => message.batchNumber)).toEqual([0, 1, 2]);
    for (const message of captured) {
      expect(message.tenant).toEqual({
        orgId: "org-a",
        userId: "user-a",
        requestId: "req-1",
      });
      expect(message.importId).toBe(result.importId);
    }
    expect(captured[0]!.rows[0]).toEqual({
      rowNumber: 2,
      orderDate: "2025-01-01",
      customerId: "c0",
      productId: "p0",
      quantity: "1",
    });
    expect(captured[2]!.rows.at(-1)?.rowNumber).toBe(121);

    const records = await forTenant(
      "org-a",
      async (client) =>
        (
          await client.query<{
            status: string;
            rows_total: number;
            rows_done: number;
            rows_failed: number;
            user_id: string;
            request_id: string;
          }>(
            `SELECT status, rows_total, rows_done, rows_failed, user_id, request_id
             FROM imports WHERE org_id = $1 AND import_id = $2`,
            ["org-a", result.importId],
          )
        ).rows,
      db.connectionString,
    );
    expect(records).toEqual([
      {
        status: "processing",
        rows_total: 120,
        rows_done: 0,
        rows_failed: 0,
        user_id: "user-a",
        request_id: "req-1",
      },
    ]);
  });

  it("hides the import from another company under the connector role", async () => {
    const result = await bulkImportOrders(
      { orgId: "org-a", userId: "user-a" },
      csvWithRows(3),
      {
        requestId: "req-rls",
        connectionString: db.connectionString,
        sendBatches: async () => undefined,
      },
    );
    const rows = await forTenant(
      "org-b",
      async (client) => {
        await client.query("SET LOCAL ROLE sales_connector");
        return (
          await client.query<{ import_id: string }>(
            "SELECT import_id FROM imports",
          )
        ).rows;
      },
      db.connectionString,
    );
    expect(rows.map((row) => row.import_id)).not.toContain(result.importId);
  });

  it("marks the import refused instead of leaving it processing when queueing fails", async () => {
    await expect(
      bulkImportOrders({ orgId: "org-a", userId: "user-a" }, csvWithRows(4), {
        requestId: "req-fail",
        connectionString: db.connectionString,
        sendBatches: async () => {
          throw new Error("queue unavailable");
        },
      }),
    ).rejects.toThrow(/queue unavailable/);

    const records = await forTenant(
      "org-a",
      async (client) =>
        (
          await client.query<{ status: string; refused_reason: string | null }>(
            `SELECT status, refused_reason FROM imports
             WHERE org_id = $1 AND request_id = $2`,
            ["org-a", "req-fail"],
          )
        ).rows,
      db.connectionString,
    );
    expect(records).toHaveLength(1);
    expect(records[0]?.status).toBe("refused");
    expect(records[0]?.refused_reason).toContain(
      "Could not queue the import rows: queue unavailable",
    );
  });
});
