import { env } from "cloudflare:workers";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newImportId, recordImport } from "../src/db/imports";
import * as schema from "../src/db/schema";
import { db as authDb, migrate, seedCompany } from "./auth-db";
import {
  handleQueueBatch,
  importRowOrderId,
  ORDER_IMPORTS_DLQ,
  ORDER_IMPORTS_QUEUE,
  type ImportQueueBatch,
  type ImportQueueMessage,
} from "../src/order-import-consumer";
import type { ImportBatchMessage } from "../src/order-imports";
import {
  createTestDatabase,
  setTenant,
  type TestDatabase,
} from "./helpers/test-db";

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  (env as Env & { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL;
const describeDb = testDatabaseUrl ? describe : describe.skip;

function fakeMessage(body: unknown) {
  const calls = { ack: 0, retry: 0 };
  const message: ImportQueueMessage = {
    body,
    ack: () => {
      calls.ack++;
    },
    retry: () => {
      calls.retry++;
    },
  };
  return { message, calls };
}

function messageFor(
  importId: string,
  rows: ImportBatchMessage["rows"],
  options: {
    orgId?: string;
    userId?: string;
    requestId?: string;
    batchNumber?: number;
  } = {},
): ImportBatchMessage {
  return {
    tenant: {
      orgId: options.orgId ?? "org-a",
      userId: options.userId ?? "user-a",
      requestId: options.requestId ?? "req-1",
    },
    importId,
    batchNumber: options.batchNumber ?? 0,
    rows,
  };
}

function batch(queue: string, messages: ImportQueueMessage[]): ImportQueueBatch {
  return { queue, messages };
}

async function importState(
  testDb: TestDatabase,
  orgId: string,
  importId: string,
) {
  await setTenant(testDb.client, orgId);
  const { rows } = await testDb.client.query<{
    status: string;
    rows_done: number;
    rows_failed: number;
    refused_reason: string | null;
  }>(
    `SELECT status, rows_done, rows_failed, refused_reason
     FROM imports WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId],
  );
  return rows[0]!;
}

async function ordersForImport(
  testDb: TestDatabase,
  orgId: string,
  importId: string,
) {
  await setTenant(testDb.client, orgId);
  const { rows } = await testDb.client.query<{
    order_id: string;
    customer_id: string;
    order_date: string;
    product_id: string;
    quantity: number;
    unit_price: string;
  }>(
    `SELECT o.order_id, o.customer_id, o.order_date::text AS order_date,
            oi.product_id, oi.quantity, oi.unit_price::text AS unit_price
     FROM orders o
     JOIN order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
     ORDER BY o.order_id`,
    [orgId],
  );
  const prefix = `${importId}-r`;
  return rows.filter((row) => row.order_id.startsWith(prefix));
}

async function failuresForImport(
  testDb: TestDatabase,
  orgId: string,
  importId: string,
) {
  await setTenant(testDb.client, orgId);
  const { rows } = await testDb.client.query<{
    row_number: number;
    reason: string;
  }>(
    `SELECT row_number, reason FROM import_failures
     WHERE org_id = $1 AND import_id = $2 ORDER BY row_number`,
    [orgId, importId],
  );
  return rows;
}

describeDb("order import queue consumers", () => {
  let testDb: TestDatabase;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    for (const orgId of ["org-a", "org-b", "org-remove", "org-demote"]) {
      await setTenant(testDb.client, orgId);
      await testDb.client.query(
        `INSERT INTO customers
         (org_id,customer_id,customer_name,customer_email,customer_city)
         VALUES ($1,'c1','Amina Khan','amina@example.com','Karachi')`,
        [orgId],
      );
      await testDb.client.query(
        `INSERT INTO categories (org_id,category_id,category_name)
         VALUES ($1,'k1','Beverages')`,
        [orgId],
      );
      await testDb.client.query(
        `INSERT INTO products
         (org_id,product_id,product_name,category_id,unit_price)
         VALUES ($1,'p1','Coffee','k1',3.00)`,
        [orgId],
      );
    }
    await migrate();
    await seedCompany("org-a", "user-a", "member");
    await seedCompany("org-remove", "user-remove", "member");
    await seedCompany("org-demote", "user-demote", "member");
  });

  afterAll(async () => {
    if (testDb) await testDb.drop();
  });

  it("saves valid rows, records failed rows with reasons, and finishes completed_with_errors", async () => {
    const importId = newImportId();
    await recordImport(
      { orgId: "org-a", userId: "user-a" },
      { importId, requestId: "req-1", rowsTotal: 7 },
      testDb.connectionString,
    );
    const { message, calls } = fakeMessage(
      messageFor(importId, [
        { rowNumber: 2, orderDate: "2025-03-01", customerId: "c1", productId: "p1", quantity: "2" },
        { rowNumber: 3, orderDate: "2025-02-30", customerId: "c1", productId: "p1", quantity: "1" },
        { rowNumber: 4, orderDate: "2025-02-01", customerId: "c1", productId: "p1", quantity: "3" },
        { rowNumber: 5, orderDate: "2025-02-01", customerId: "c1", productId: "p1", quantity: "abc" },
        { rowNumber: 6, orderDate: "2025-02-01", customerId: "missing", productId: "p1", quantity: "1" },
        { rowNumber: 7, orderDate: "2025-02-01", customerId: "c1", productId: "missing", quantity: "1" },
        { rowNumber: 8, orderDate: "2025-02-01", customerId: "c1", productId: "p1", quantity: "0" },
      ]),
    );

    await handleQueueBatch(
      batch(ORDER_IMPORTS_QUEUE, [message]),
      { connectionString: testDb.connectionString },
    );

    expect(calls).toEqual({ ack: 1, retry: 0 });
    expect(await importState(testDb, "org-a", importId)).toEqual({
      status: "completed_with_errors",
      rows_done: 2,
      rows_failed: 5,
      refused_reason: null,
    });

    const orders = await ordersForImport(testDb, "org-a", importId);
    expect(orders).toEqual([
      {
        order_id: importRowOrderId(importId, 2),
        customer_id: "c1",
        order_date: "2025-03-01",
        product_id: "p1",
        quantity: 2,
        unit_price: "3.00",
      },
      {
        order_id: importRowOrderId(importId, 4),
        customer_id: "c1",
        order_date: "2025-02-01",
        product_id: "p1",
        quantity: 3,
        unit_price: "3.00",
      },
    ]);

    const failures = await failuresForImport(testDb, "org-a", importId);
    expect(failures.map((failure) => failure.row_number)).toEqual([3, 5, 6, 7, 8]);
    expect(failures[0]!.reason).toMatch(/order_date/);
    expect(failures[1]!.reason).toMatch(/quantity/);
    expect(failures[2]!.reason).toMatch(/customer_id/);
    expect(failures[3]!.reason).toMatch(/product_id/);
    expect(failures[4]!.reason).toMatch(/quantity/);
  });

  it("is idempotent: delivering the same batch twice changes neither orders nor counters", async () => {
    const importId = newImportId();
    await recordImport(
      { orgId: "org-a", userId: "user-a" },
      { importId, requestId: "req-dup", rowsTotal: 3 },
      testDb.connectionString,
    );
    const payload = messageFor(
      importId,
      [
        { rowNumber: 2, orderDate: "2025-04-01", customerId: "c1", productId: "p1", quantity: "1" },
        { rowNumber: 3, orderDate: "2025-04-02", customerId: "c1", productId: "p1", quantity: "2" },
        { rowNumber: 4, orderDate: "bad-date", customerId: "c1", productId: "p1", quantity: "1" },
      ],
      { requestId: "req-dup" },
    );

    const first = fakeMessage(payload);
    await handleQueueBatch(
      batch(ORDER_IMPORTS_QUEUE, [first.message]),
      { connectionString: testDb.connectionString },
    );
    expect(first.calls).toEqual({ ack: 1, retry: 0 });
    expect(await importState(testDb, "org-a", importId)).toMatchObject({
      status: "completed_with_errors",
      rows_done: 2,
      rows_failed: 1,
    });
    expect(await ordersForImport(testDb, "org-a", importId)).toHaveLength(2);
    expect(await failuresForImport(testDb, "org-a", importId)).toHaveLength(1);

    const second = fakeMessage(payload);
    await handleQueueBatch(
      batch(ORDER_IMPORTS_QUEUE, [second.message]),
      { connectionString: testDb.connectionString },
    );
    expect(second.calls).toEqual({ ack: 1, retry: 0 });
    expect(await importState(testDb, "org-a", importId)).toMatchObject({
      status: "completed_with_errors",
      rows_done: 2,
      rows_failed: 1,
    });
    expect(await ordersForImport(testDb, "org-a", importId)).toHaveLength(2);
    expect(await failuresForImport(testDb, "org-a", importId)).toHaveLength(1);
  });

  it("scopes a message to the import's company and envelope, writing nothing for a forgery", async () => {
    const importId = newImportId();
    await recordImport(
      { orgId: "org-a", userId: "user-a" },
      { importId, requestId: "req-scope", rowsTotal: 1 },
      testDb.connectionString,
    );
    const rows = [
      { rowNumber: 2, orderDate: "2025-05-01", customerId: "c1", productId: "p1", quantity: "1" },
    ];

    for (const forged of [
      messageFor(importId, rows, { orgId: "org-b", requestId: "req-scope" }),
      messageFor(importId, rows, { userId: "user-b", requestId: "req-scope" }),
      messageFor(importId, rows, { requestId: "req-other" }),
    ]) {
      const { message, calls } = fakeMessage(forged);
      await handleQueueBatch(
        batch(ORDER_IMPORTS_QUEUE, [message]),
        { connectionString: testDb.connectionString },
      );
      expect(calls).toEqual({ ack: 1, retry: 0 });
      expect(await ordersForImport(testDb, "org-a", importId)).toEqual([]);
      expect(await ordersForImport(testDb, "org-b", importId)).toEqual([]);
    }
    expect(await importState(testDb, "org-a", importId)).toMatchObject({
      status: "processing",
      rows_done: 0,
    });
  });

  it("refuses the remaining batches when the user is removed mid-import", async () => {
    const orgId = "org-remove";
    const userId = "user-remove";
    const importId = newImportId();
    await recordImport(
      { orgId, userId },
      { importId, requestId: "req-remove", rowsTotal: 4 },
      testDb.connectionString,
    );
    const first = fakeMessage(
      messageFor(
        importId,
        [
          { rowNumber: 2, orderDate: "2025-06-01", customerId: "c1", productId: "p1", quantity: "1" },
          { rowNumber: 3, orderDate: "2025-06-02", customerId: "c1", productId: "p1", quantity: "1" },
        ],
        { orgId, userId, requestId: "req-remove", batchNumber: 0 },
      ),
    );
    await handleQueueBatch(
      batch(ORDER_IMPORTS_QUEUE, [first.message]),
      { connectionString: testDb.connectionString },
    );
    expect(first.calls).toEqual({ ack: 1, retry: 0 });
    expect(await importState(testDb, orgId, importId)).toMatchObject({
      status: "processing",
      rows_done: 2,
    });
    expect(await ordersForImport(testDb, orgId, importId)).toHaveLength(2);

    await authDb
      .delete(schema.member)
      .where(
        and(
          eq(schema.member.organizationId, orgId),
          eq(schema.member.userId, userId),
        ),
      );

    const second = fakeMessage(
      messageFor(
        importId,
        [
          { rowNumber: 4, orderDate: "2025-06-03", customerId: "c1", productId: "p1", quantity: "1" },
          { rowNumber: 5, orderDate: "2025-06-04", customerId: "c1", productId: "p1", quantity: "1" },
        ],
        { orgId, userId, requestId: "req-remove", batchNumber: 1 },
      ),
    );
    await handleQueueBatch(
      batch(ORDER_IMPORTS_QUEUE, [second.message]),
      { connectionString: testDb.connectionString },
    );

    expect(second.calls).toEqual({ ack: 1, retry: 0 });
    const state = await importState(testDb, orgId, importId);
    expect(state.status).toBe("refused");
    expect(state.refused_reason).toMatch(/no longer a member/);
    expect(state.rows_done).toBe(2);
    expect(await ordersForImport(testDb, orgId, importId)).toHaveLength(2);
  });

  it("refuses the remaining batches when the user is demoted mid-import", async () => {
    const orgId = "org-demote";
    const userId = "user-demote";
    const importId = newImportId();
    await recordImport(
      { orgId, userId },
      { importId, requestId: "req-demote", rowsTotal: 4 },
      testDb.connectionString,
    );
    const first = fakeMessage(
      messageFor(
        importId,
        [
          { rowNumber: 2, orderDate: "2025-07-01", customerId: "c1", productId: "p1", quantity: "1" },
          { rowNumber: 3, orderDate: "2025-07-02", customerId: "c1", productId: "p1", quantity: "1" },
        ],
        { orgId, userId, requestId: "req-demote", batchNumber: 0 },
      ),
    );
    await handleQueueBatch(
      batch(ORDER_IMPORTS_QUEUE, [first.message]),
      { connectionString: testDb.connectionString },
    );
    expect(first.calls).toEqual({ ack: 1, retry: 0 });
    expect(await ordersForImport(testDb, orgId, importId)).toHaveLength(2);

    await authDb
      .update(schema.member)
      .set({ role: "guest" })
      .where(
        and(
          eq(schema.member.organizationId, orgId),
          eq(schema.member.userId, userId),
        ),
      );

    const second = fakeMessage(
      messageFor(
        importId,
        [
          { rowNumber: 4, orderDate: "2025-07-03", customerId: "c1", productId: "p1", quantity: "1" },
          { rowNumber: 5, orderDate: "2025-07-04", customerId: "c1", productId: "p1", quantity: "1" },
        ],
        { orgId, userId, requestId: "req-demote", batchNumber: 1 },
      ),
    );
    await handleQueueBatch(
      batch(ORDER_IMPORTS_QUEUE, [second.message]),
      { connectionString: testDb.connectionString },
    );
    expect(second.calls).toEqual({ ack: 1, retry: 0 });
    const state = await importState(testDb, orgId, importId);
    expect(state.status).toBe("refused");
    expect(state.refused_reason).toMatch(/role may not import/);
    expect(state.rows_done).toBe(2);
    expect(await ordersForImport(testDb, orgId, importId)).toHaveLength(2);
  });

  it("retries transient membership errors, refuses a role that may not import, and acks malformed messages", async () => {
    const importId = newImportId();
    await recordImport(
      { orgId: "org-a", userId: "user-a" },
      { importId, requestId: "req-transient", rowsTotal: 1 },
      testDb.connectionString,
    );
    const payload = messageFor(
      importId,
      [
        { rowNumber: 2, orderDate: "2025-07-01", customerId: "c1", productId: "p1", quantity: "1" },
      ],
      { requestId: "req-transient" },
    );

    const transient = fakeMessage(payload);
    await handleQueueBatch(batch(ORDER_IMPORTS_QUEUE, [transient.message]), {
      connectionString: testDb.connectionString,
      resolveUser: async () => {
        throw new Error("D1 temporarily unavailable");
      },
      log: () => undefined,
    });
    expect(transient.calls).toEqual({ ack: 0, retry: 1 });
    expect(await ordersForImport(testDb, "org-a", importId)).toEqual([]);
    expect(await importState(testDb, "org-a", importId)).toMatchObject({
      status: "processing",
      rows_done: 0,
    });

    const denied = fakeMessage(payload);
    await handleQueueBatch(batch(ORDER_IMPORTS_QUEUE, [denied.message]), {
      connectionString: testDb.connectionString,
      resolveUser: async () => ({
        orgId: "org-a",
        userId: "user-a",
        role: "guest",
        tier: "shared",
      }),
      log: () => undefined,
    });
    expect(denied.calls).toEqual({ ack: 1, retry: 0 });
    const state = await importState(testDb, "org-a", importId);
    expect(state.status).toBe("refused");
    expect(state.refused_reason).toMatch(/role may not import/);
    expect(await ordersForImport(testDb, "org-a", importId)).toEqual([]);

    const malformed = fakeMessage({ tenant: "not-an-envelope" });
    const logs: string[] = [];
    await handleQueueBatch(batch(ORDER_IMPORTS_QUEUE, [malformed.message]), {
      connectionString: testDb.connectionString,
      log: (line) => logs.push(line),
    });
    expect(malformed.calls).toEqual({ ack: 1, retry: 0 });
    expect(logs.join("\n")).toMatch(/malformed/);

    const unknown = fakeMessage(payload);
    await handleQueueBatch(batch("some-other-queue", [unknown.message]), {
      connectionString: testDb.connectionString,
      log: (line) => logs.push(line),
    });
    expect(unknown.calls).toEqual({ ack: 1, retry: 0 });
    expect(logs.join("\n")).toMatch(/unknown queue/);
  });

  it("lets the dead-letter consumer mark unsaved rows failed so the import finishes, safely on redelivery", async () => {
    const importId = newImportId();
    await recordImport(
      { orgId: "org-a", userId: "user-a" },
      { importId, requestId: "req-dlq", rowsTotal: 3 },
      testDb.connectionString,
    );
    // Row 2 was saved by a successful earlier delivery.
    const first = fakeMessage(
      messageFor(
        importId,
        [
          { rowNumber: 2, orderDate: "2025-08-01", customerId: "c1", productId: "p1", quantity: "1" },
        ],
        { requestId: "req-dlq", batchNumber: 0 },
      ),
    );
    await handleQueueBatch(batch(ORDER_IMPORTS_QUEUE, [first.message]), {
      connectionString: testDb.connectionString,
    });
    expect(first.calls.ack).toBe(1);
    expect(await importState(testDb, "org-a", importId)).toMatchObject({
      status: "processing",
      rows_done: 1,
      rows_failed: 0,
    });

    const dlqPayload = messageFor(
      importId,
      [
        { rowNumber: 2, orderDate: "2025-08-01", customerId: "c1", productId: "p1", quantity: "1" },
        { rowNumber: 3, orderDate: "2025-08-02", customerId: "c1", productId: "p1", quantity: "2" },
        { rowNumber: 4, orderDate: "2025-08-03", customerId: "c1", productId: "p1", quantity: "3" },
      ],
      { requestId: "req-dlq", batchNumber: 1 },
    );

    const dlq = fakeMessage(dlqPayload);
    await handleQueueBatch(batch(ORDER_IMPORTS_DLQ, [dlq.message]), {
      connectionString: testDb.connectionString,
    });
    expect(dlq.calls).toEqual({ ack: 1, retry: 0 });
    expect(await importState(testDb, "org-a", importId)).toMatchObject({
      status: "completed_with_errors",
      rows_done: 1,
      rows_failed: 2,
    });
    expect((await ordersForImport(testDb, "org-a", importId)).map((row) => row.order_id)).toEqual([
      importRowOrderId(importId, 2),
    ]);
    const failures = await failuresForImport(testDb, "org-a", importId);
    expect(failures.map((failure) => failure.row_number)).toEqual([3, 4]);
    expect(failures[0]!.reason).toMatch(/repeated retries/);

    const redelivered = fakeMessage(dlqPayload);
    await handleQueueBatch(batch(ORDER_IMPORTS_DLQ, [redelivered.message]), {
      connectionString: testDb.connectionString,
    });
    expect(redelivered.calls).toEqual({ ack: 1, retry: 0 });
    expect(await importState(testDb, "org-a", importId)).toMatchObject({
      status: "completed_with_errors",
      rows_done: 1,
      rows_failed: 2,
    });
    expect(await failuresForImport(testDb, "org-a", importId)).toHaveLength(2);
  });
});
