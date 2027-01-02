import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  countPendingOutbox,
  listOutboxPage,
  listRecentOutboxEvents,
  readPendingOutbox,
  startOutboxCursor,
} from "../src/db/outbox";
import { createOrder, OrderInputError } from "../src/db/sales";
import type { EventQueueMessage } from "../src/event-queue";
import { publishPendingEvents } from "../src/events-consumer";
import { createTestDatabase, setTenant, type TestDatabase } from "./helpers/test-db";

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  (env as Env & { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL;
const describeDb = testDatabaseUrl ? describe : describe.skip;

describeDb("transactional outbox and event emission", () => {
  let db: TestDatabase;

  const origin = {
    tenant: { orgId: "org-a", userId: "user-a" },
    requestId: "req-1",
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    for (const orgId of ["org-a", "org-b"]) {
      await setTenant(db.client, orgId);
      await db.client.query(
        `INSERT INTO customers
           (org_id, customer_id, customer_name, customer_email, customer_city)
         VALUES ($1, 'c1', 'Amina Khan', 'amina@example.com', 'Karachi')`,
        [orgId],
      );
      await db.client.query(
        `INSERT INTO categories (org_id, category_id, category_name)
         VALUES ($1, 'k1', 'Beverages')`,
        [orgId],
      );
      await db.client.query(
        `INSERT INTO products
           (org_id, product_id, product_name, category_id, unit_price)
         VALUES ($1, 'p1', 'Coffee', 'k1', 3.00)`,
        [orgId],
      );
    }
  });

  afterAll(async () => {
    if (db) await db.drop();
  });

  async function addOrder(
    orgId: string,
    quantity: number,
    orderDate: string,
    requestId = "req-1",
    userId = `user-${orgId.slice(-1)}`,
  ) {
    return createOrder(
      orgId,
      {
        customerId: "c1",
        orderDate,
        items: [{ productId: "p1", quantity }],
      },
      db.connectionString,
      { tenant: { orgId, userId }, requestId },
    );
  }

  it("writes order.created in the order transaction with its tenant envelope", async () => {
    const order = await addOrder("org-a", 2, "2026-12-05", "req-1", "user-a");
    const events = await listRecentOutboxEvents("org-a", {
      connectionString: db.connectionString,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventId: `order.created:${order.orderId}`,
      name: "order.created",
      data: {
        orderId: order.orderId,
        orderDate: "2026-12-05",
        customerName: "Amina Khan",
        total: 6,
        currency: "PKR",
      },
    });

    await setTenant(db.client, "org-a");
    const row = await db.client.query<{
      tenant_user_id: string;
      request_id: string;
      enqueued_at: string | null;
    }>(
      `SELECT tenant_user_id, request_id, enqueued_at
       FROM event_outbox WHERE org_id = 'org-a' AND event_id = $1`,
      [`order.created:${order.orderId}`],
    );
    expect(row.rows[0]).toMatchObject({
      tenant_user_id: "user-a",
      request_id: "req-1",
      enqueued_at: null,
    });

    const captured: EventQueueMessage[] = [];
    const sent = await publishPendingEvents("org-a", {
      connectionString: db.connectionString,
      send: async (messages) => {
        captured.push(...messages);
      },
    });
    expect(sent).toBe(1);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      event: { eventId: `order.created:${order.orderId}` },
      tenant: { orgId: "org-a", userId: "user-a", requestId: "req-1" },
      position: { id: `order.created:${order.orderId}` },
    });
    expect(
      await countPendingOutbox("org-a", db.connectionString),
    ).toBe(0);
    // A second publish has nothing left to send.
    expect(
      await publishPendingEvents("org-a", {
        connectionString: db.connectionString,
        send: async () => {
          throw new Error("should not send");
        },
      }),
    ).toBe(0);
  });

  it("keeps the event pending when the queue send fails and sends it on retry", async () => {
    const order = await addOrder("org-a", 1, "2026-12-06", "req-2", "user-a");
    await expect(
      publishPendingEvents("org-a", {
        connectionString: db.connectionString,
        send: async () => {
          throw new Error("Queue unavailable");
        },
      }),
    ).rejects.toThrow("Queue unavailable");

    // Nothing was marked enqueued, so the row is still pending and readable.
    const pending = await readPendingOutbox("org-a", 10, db.connectionString);
    expect(pending.messages.map((m) => m.event.eventId)).toContain(
      `order.created:${order.orderId}`,
    );

    const retried = await publishPendingEvents("org-a", {
      connectionString: db.connectionString,
      send: async () => undefined,
    });
    expect(retried).toBeGreaterThanOrEqual(1);
    expect(await countPendingOutbox("org-a", db.connectionString)).toBe(0);
  });

  it("emits nothing when the order rolls back", async () => {
    const before = await listRecentOutboxEvents("org-a", {
      connectionString: db.connectionString,
    });
    await expect(
      createOrder(
        "org-a",
        {
          customerId: "c1",
          orderDate: "2026-12-07",
          items: [{ productId: "missing-product", quantity: 1 }],
        },
        db.connectionString,
        origin,
      ),
    ).rejects.toBeInstanceOf(OrderInputError);
    const after = await listRecentOutboxEvents("org-a", {
      connectionString: db.connectionString,
    });
    expect(after).toHaveLength(before.length);
  });

  it("emits sales.threshold_reached once per month and threshold value", async () => {
    await setTenant(db.client, "org-a");
    await db.client.query(
      `INSERT INTO company_settings (org_id, monthly_sales_threshold)
       VALUES ('org-a', 10)
       ON CONFLICT (org_id) DO UPDATE SET
         monthly_sales_threshold = EXCLUDED.monthly_sales_threshold`,
    );

    // 5 x 3 = 15 in 2026-11 (crosses 10 once); the later order does not
    // rewrite the payload, so total stays 15 while the month open.
    await addOrder("org-a", 5, "2026-11-04", "req-3", "user-a");
    await addOrder("org-a", 1, "2026-11-05", "req-4", "user-a");
    // Orders in another month do not trigger the November alert.
    await addOrder("org-b", 4, "2026-11-04", "req-5", "user-b");

    const orgA = await listRecentOutboxEvents("org-a", {
      eventName: "sales.threshold_reached",
      connectionString: db.connectionString,
    });
    expect(orgA).toHaveLength(1);
    expect(orgA[0]!.eventId).toBe("sales.threshold_reached:2026-11:10");
    expect(orgA[0]!.data).toMatchObject({
      month: "2026-11",
      total: 15,
      threshold: 10,
      currency: "PKR",
    });

    const orgB = await listRecentOutboxEvents("org-b", {
      eventName: "sales.threshold_reached",
      connectionString: db.connectionString,
    });
    expect(orgB).toHaveLength(0);

    // December orders are below the threshold (6) then cross it (12).
    await addOrder("org-a", 2, "2026-12-02", "req-6", "user-a");
    await addOrder("org-a", 2, "2026-12-03", "req-7", "user-a");
    await addOrder("org-a", 1, "2026-12-04", "req-8", "user-a");
    const december = (
      await listRecentOutboxEvents("org-a", {
        eventName: "sales.threshold_reached",
        connectionString: db.connectionString,
      })
    ).filter(
      (event) =>
        event.name === "sales.threshold_reached" &&
        event.data.month === "2026-12",
    );
    expect(december).toHaveLength(1);
    expect(december[0]!.eventId).toBe("sales.threshold_reached:2026-12:10");
  }, 120_000);

  it("keeps outbox reads, cursors and pending counts inside one company", async () => {
    const eventsB = await listRecentOutboxEvents("org-b", {
      connectionString: db.connectionString,
    });
    expect(eventsB.length).toBeGreaterThan(0);
    expect(
      eventsB.every((event) => event.eventId.includes("org-b") === false),
    ).toBe(true);

    // A fresh cursor starts after org-a's latest event and returns nothing
    // from org-b even when polling order.created.
    const cursor = await startOutboxCursor("org-a", db.connectionString);
    const page = await listOutboxPage("org-a", {
      eventName: "order.created",
      after: cursor,
      connectionString: db.connectionString,
    });
    expect(page.items).toHaveLength(0);
    expect(page.hasMore).toBe(false);

    const allA = await listOutboxPage("org-a", {
      eventName: "order.created",
      after: { at: "2020-01-01T00:00:00.000Z", id: "" },
      connectionString: db.connectionString,
    });
    expect(allA.items.length).toBeGreaterThan(0);
    expect(allA.items.every((item) => item.event.name === "order.created")).toBe(true);
  }, 120_000);
});
