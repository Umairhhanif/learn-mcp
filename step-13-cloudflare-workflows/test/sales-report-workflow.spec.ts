import { env, type WorkflowStep } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/tenant-db";
import {
  ensureReport,
  finalizeSalesReport,
  getReport,
  getReportForUser,
  recordOrderPage,
} from "../src/db/reports";
import {
  executeSalesReport,
  IMPORT_SETTLE_SLEEP,
  REPORT_APPROVAL_EVENT,
  REPORT_APPROVAL_TIMEOUT,
  type SalesReportParams,
} from "../src/sales-report-workflow";
import {
  approveReport,
  getSalesReportStatus,
  ReportNotFoundError,
  ReportPermissionError,
  ReportStateError,
  startSalesReport,
} from "../src/sales-reports";
import {
  createTestDatabase,
  setTenant,
  type TestDatabase,
} from "./helpers/test-db";

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  (env as Env & { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL;
const describeDb = testDatabaseUrl ? describe : describe.skip;

// A stand-in for the Workflow step object: it runs each named step once and
// returns the saved result after that, the way Workflows does across a resume.
// `forget` simulates a step that never saved its result and must run again.
type FakeApproval = "timeout" | { payload: unknown };

class FakeStep {
  private readonly results = new Map<string, unknown>();
  readonly events: string[] = [];
  readonly sleepCalls: Array<{ name: string; duration: unknown }> = [];
  readonly waitCalls: Array<{
    name: string;
    options: { type: string; timeout?: unknown };
  }> = [];

  constructor(
    private readonly approval: FakeApproval = {
      payload: { approverId: "admin-1" },
    },
  ) {}

  async do<T>(name: string, second: unknown, third?: unknown): Promise<T> {
    const callback = (
      typeof second === "function" ? second : third
    ) as (context: unknown) => Promise<T>;
    if (this.results.has(name)) {
      this.events.push(`cached:${name}`);
      return this.results.get(name) as T;
    }
    this.events.push(`run:${name}`);
    const value = await callback({
      step: { name, count: 1 },
      attempt: 1,
      config: {},
    });
    this.results.set(name, value);
    return value;
  }

  async sleep(name: string, duration: unknown): Promise<void> {
    const key = `sleep:${name}`;
    if (this.results.has(key)) {
      this.events.push(`cached:${key}`);
      return;
    }
    this.events.push(`sleep:${name}`);
    this.results.set(key, true);
    this.sleepCalls.push({ name, duration });
  }

  async sleepUntil(): Promise<void> {}

  async waitForEvent<T>(
    name: string,
    options: { type: string; timeout?: unknown },
  ): Promise<{ payload: T; timestamp: Date; type: string }> {
    const key = `wait:${name}`;
    if (this.results.has(key)) {
      this.events.push(`cached:${key}`);
      return this.results.get(key) as {
        payload: T;
        timestamp: Date;
        type: string;
      };
    }
    this.events.push(`wait:${name}`);
    this.waitCalls.push({ name, options });
    if (this.approval === "timeout") {
      throw new Error("Wait for event timed out");
    }
    const event = {
      payload: this.approval.payload as T,
      timestamp: new Date(0),
      type: options.type,
    };
    this.results.set(key, event);
    return event;
  }

  asWorkflowStep(): WorkflowStep {
    return this as unknown as WorkflowStep;
  }

  forget(name: string): void {
    this.results.delete(name);
  }
}

type OrderItemSeed = {
  productId: string;
  quantity: number;
  unitPrice: string;
};

async function seedOrder(
  db: TestDatabase,
  orgId: string,
  orderId: string,
  customerId: string,
  orderDate: string,
  items: OrderItemSeed[],
): Promise<void> {
  await db.client.query(
    `INSERT INTO orders (org_id, order_id, customer_id, order_date)
     VALUES ($1, $2, $3, $4::date)`,
    [orgId, orderId, customerId, orderDate],
  );
  for (const item of items) {
    await db.client.query(
      `INSERT INTO order_items
        (org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5::numeric)`,
      [orgId, orderId, item.productId, item.quantity, item.unitPrice],
    );
  }
}

describeDb("generate_sales_report Workflow steps", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();

    // Company A: four 2025 orders across two months, two products, two
    // customers, plus orders just outside 2025 that must not be counted.
    await setTenant(db.client, "org-a");
    await db.client.query(
      `INSERT INTO categories (org_id, category_id, category_name)
       VALUES ('org-a', 'k1', 'Beverages')`,
    );
    await db.client.query(
      `INSERT INTO customers
        (org_id, customer_id, customer_name, customer_email, customer_city)
       VALUES
        ('org-a', 'c1', 'Alice', 'alice@example.com', 'Karachi'),
        ('org-a', 'c2', 'Bob', 'bob@example.com', 'Lahore')`,
    );
    await db.client.query(
      `INSERT INTO products
        (org_id, product_id, product_name, category_id, unit_price)
       VALUES
        ('org-a', 'p1', 'Coffee', 'k1', 10.00),
        ('org-a', 'p2', 'Tea', 'k1', 5.00)`,
    );
    await seedOrder(db, "org-a", "o1", "c1", "2025-01-15", [
      { productId: "p1", quantity: 2, unitPrice: "10.00" },
      { productId: "p2", quantity: 1, unitPrice: "5.00" },
    ]);
    await seedOrder(db, "org-a", "o2", "c2", "2025-01-20", [
      { productId: "p1", quantity: 1, unitPrice: "10.00" },
    ]);
    await seedOrder(db, "org-a", "o3", "c1", "2025-03-02", [
      { productId: "p2", quantity: 4, unitPrice: "5.00" },
    ]);
    await seedOrder(db, "org-a", "o4", "c1", "2025-03-15", [
      { productId: "p1", quantity: 3, unitPrice: "10.00" },
    ]);
    // Adjacent years: 2024-12-31 and 2026-01-01.
    await seedOrder(db, "org-a", "o5", "c1", "2024-12-31", [
      { productId: "p1", quantity: 1, unitPrice: "10.00" },
    ]);
    await seedOrder(db, "org-a", "o6", "c1", "2026-01-01", [
      { productId: "p2", quantity: 2, unitPrice: "5.00" },
    ]);

    // Company B uses the same keys with a much larger price, so any leak into
    // company A's report is impossible to miss.
    await setTenant(db.client, "org-b");
    await db.client.query(
      `INSERT INTO categories (org_id, category_id, category_name)
       VALUES ('org-b', 'k1', 'Beverages')`,
    );
    await db.client.query(
      `INSERT INTO customers
        (org_id, customer_id, customer_name, customer_email, customer_city)
       VALUES ('org-b', 'c1', 'Other Company Customer', 'other@example.com', 'Quetta')`,
    );
    await db.client.query(
      `INSERT INTO products
        (org_id, product_id, product_name, category_id, unit_price)
       VALUES ('org-b', 'p1', 'Coffee', 'k1', 999.00)`,
    );
    await seedOrder(db, "org-b", "o1", "c1", "2025-01-15", [
      { productId: "p1", quantity: 1, unitPrice: "999.00" },
    ]);
  });

  afterAll(async () => {
    if (db) await db.drop();
  });

  function paramsFor(runId: string, year = 2025): SalesReportParams {
    return {
      tenant: { orgId: "org-a", userId: "user-a", requestId: "req-1" },
      runId,
      year,
    };
  }

  function deps(
    resolveUser: (
      orgId: string,
      userId: string,
    ) => Promise<{ role: string } | null> = async (_orgId, userId) => ({
      role: userId.startsWith("admin") ? "admin" : "member",
    }),
  ) {
    return {
      connectionString: db.connectionString,
      resolveUser,
      orderPageSize: 2,
    };
  }

  // These two tests open several short Postgres connections on a fresh scratch
  // database, which can take longer than the suite's default 30 seconds.
  it(
    "pages a year's orders, computes the report, waits for approval and publishes it",
    async () => {
      const step = new FakeStep();
      const runId = "rpt_test_main";
      const outcome = await executeSalesReport(
        paramsFor(runId),
        step.asWorkflowStep(),
        deps(),
      );

      expect(outcome).toEqual({
        runId,
        status: "published",
        approvedBy: "admin-1",
      });
      expect(step.events).toEqual([
        "run:prepare-report",
        "run:check-starter",
        "sleep:settle-imports",
        "run:load-orders-page-0",
        "run:load-orders-page-1",
        "run:compute-report",
        "wait:await-approval",
        "run:publish-report",
      ]);
      expect(step.sleepCalls).toEqual([
        { name: "settle-imports", duration: IMPORT_SETTLE_SLEEP },
      ]);
      expect(step.waitCalls).toEqual([
        {
          name: "await-approval",
          options: {
            type: REPORT_APPROVAL_EVENT,
            timeout: REPORT_APPROVAL_TIMEOUT,
          },
        },
      ]);

      const report = await getReport("org-a", runId, db.connectionString);
      expect(report).not.toBeNull();
      expect(report!.userId).toBe("user-a");
      expect(report!.requestId).toBe("req-1");
      expect(report!.year).toBe(2025);
      expect(report!.status).toBe("published");
      expect(report!.currentStep).toBe("published");
      expect(report!.pagesDone).toBe(2);
      expect(report!.approvedBy).toBe("admin-1");
      expect(report!.publishedAt).not.toBeNull();
      expect(report!.report).toEqual({
        year: 2025,
        ordersCounted: 4,
        totals: { revenue: 85, orders: 4, units: 11 },
        byMonth: [
          { month: "2025-01", revenue: 35, orders: 2 },
          { month: "2025-03", revenue: 50, orders: 2 },
        ],
        topProducts: [
          { productId: "p1", productName: "Coffee", units: 6, revenue: 60 },
          { productId: "p2", productName: "Tea", units: 5, revenue: 25 },
        ],
        topCustomers: [
          { customerId: "c1", customerName: "Alice", orders: 3, revenue: 75 },
          { customerId: "c2", customerName: "Bob", orders: 1, revenue: 10 },
        ],
      });
      // The 2024 and 2026 orders and company B's 999 order are not included.
      expect(JSON.stringify(report!.report)).not.toContain("999");

      const parts = await forTenant(
        "org-a",
        async (client) =>
          (
            await client.query<{
              page: number;
              orders_count: number;
            }>(
              `SELECT page, orders_count FROM report_parts
               WHERE org_id = $1 AND run_id = $2 ORDER BY page`,
              ["org-a", runId],
            )
          ).rows,
        db.connectionString,
      );
      expect(parts).toEqual([
        { page: 0, orders_count: 2 },
        { page: 1, orders_count: 2 },
      ]);

      // Another company and another user in the same company see nothing.
      expect(await getReport("org-b", runId, db.connectionString)).toBeNull();
      expect(
        await getReportForUser(
          { orgId: "org-a", userId: "user-b" },
          runId,
          db.connectionString,
        ),
      ).toBeNull();

      // A retried publish step finds the row already published and does not
      // publish it again.
      const publishedAt = report!.publishedAt;
      step.forget("publish-report");
      step.events.length = 0;
      const again = await executeSalesReport(
        paramsFor(runId),
        step.asWorkflowStep(),
        deps(),
      );
      expect(again).toEqual({
        runId,
        status: "published",
        approvedBy: "admin-1",
      });
      expect(step.events).toEqual([
        "cached:prepare-report",
        "cached:check-starter",
        "cached:sleep:settle-imports",
        "cached:load-orders-page-0",
        "cached:load-orders-page-1",
        "cached:compute-report",
        "cached:wait:await-approval",
        "run:publish-report",
      ]);
      const afterRetry = await getReport("org-a", runId, db.connectionString);
      expect(afterRetry!.publishedAt).toBe(publishedAt);
    },
    120_000,
  );

  it(
    "is safe to retry pages and compute before publish: rows are replaced, not duplicated",
    async () => {
      const runId = "rpt_test_retry";
      await ensureReport(
        { orgId: "org-a", runId, userId: "user-a", requestId: "req-retry", year: 2025 },
        db.connectionString,
      );

      const page0 = await recordOrderPage(
        { orgId: "org-a", runId, year: 2025, page: 0, cursor: null, limit: 2 },
        db.connectionString,
      );
      expect(page0).toMatchObject({ page: 0, ordersInPage: 2, hasMore: true });
      // Retrying page 0 replaces the same part and returns the same cursor.
      const page0Again = await recordOrderPage(
        { orgId: "org-a", runId, year: 2025, page: 0, cursor: null, limit: 2 },
        db.connectionString,
      );
      expect(page0Again).toEqual(page0);

      const page1 = await recordOrderPage(
        {
          orgId: "org-a",
          runId,
          year: 2025,
          page: 1,
          cursor: page0Again.nextCursor,
          limit: 2,
        },
        db.connectionString,
      );
      expect(page1).toMatchObject({
        page: 1,
        ordersInPage: 2,
        hasMore: false,
        nextCursor: null,
      });

      // Computing twice from the saved parts gives the same report.
      const firstReport = await finalizeSalesReport(
        "org-a",
        runId,
        2025,
        db.connectionString,
      );
      const secondReport = await finalizeSalesReport(
        "org-a",
        runId,
        2025,
        db.connectionString,
      );
      expect(secondReport).toEqual(firstReport);
      expect(firstReport.totals).toEqual({
        revenue: 85,
        orders: 4,
        units: 11,
      });

      const row = await getReport("org-a", runId, db.connectionString);
      expect(row!.status).toBe("awaiting_approval");
      expect(row!.pagesDone).toBe(2);
      const parts = await forTenant(
        "org-a",
        async (client) =>
          (
            await client.query<{ page: number; orders_count: number }>(
              `SELECT page, orders_count FROM report_parts
               WHERE org_id = $1 AND run_id = $2 ORDER BY page`,
              ["org-a", runId],
            )
          ).rows,
        db.connectionString,
      );
      expect(parts).toEqual([
        { page: 0, orders_count: 2 },
        { page: 1, orders_count: 2 },
      ]);
    },
    120_000,
  );

  it("refuses the run when the starter is no longer a member", async () => {
    const step = new FakeStep();
    const runId = "rpt_test_removed";
    const outcome = await executeSalesReport(
      paramsFor(runId),
      step.asWorkflowStep(),
      deps(async () => null),
    );

    expect(outcome).toEqual({
      runId,
      status: "refused",
      reason:
        "The user who started the report is no longer a member of this company.",
    });
    expect(step.events).toEqual(["run:prepare-report", "run:check-starter"]);
    expect(step.sleepCalls).toEqual([]);

    const report = await getReport("org-a", runId, db.connectionString);
    expect(report!.status).toBe("refused");
    expect(report!.refusedReason).toContain("no longer a member");
    expect(report!.report).toBeNull();
    expect(report!.pagesDone).toBe(0);
  });

  it("refuses a role that may not generate reports", async () => {
    const step = new FakeStep();
    const runId = "rpt_test_role";
    const outcome = await executeSalesReport(
      paramsFor(runId),
      step.asWorkflowStep(),
      deps(async () => ({ role: "guest" })),
    );
    expect(outcome.status).toBe("refused");
    const report = await getReport("org-a", runId, db.connectionString);
    expect(report!.refusedReason).toContain("current role");
  });

  it("fails immediately with NonRetryableError on invalid params", async () => {
    const step = new FakeStep();
    await expect(
      executeSalesReport(
        { ...paramsFor("rpt_invalid"), year: 1999 },
        step.asWorkflowStep(),
        deps(),
      ),
    ).rejects.toThrow(/invalid params/i);
    expect(step.events).toEqual([]);
  });

  it("records the failed step and error on the report row, then rethrows", async () => {
    const step = new FakeStep();
    const runId = "rpt_test_failed";
    await expect(
      executeSalesReport(paramsFor(runId), step.asWorkflowStep(), deps(async () => {
        throw new Error("D1 unavailable");
      })),
    ).rejects.toThrow(/D1 unavailable/);
    expect(step.events).toEqual([
      "run:prepare-report",
      "run:check-starter",
      "run:mark-failed",
    ]);

    const report = await getReport("org-a", runId, db.connectionString);
    expect(report!.status).toBe("failed");
    expect(report!.currentStep).toBe("check-starter");
    expect(report!.error).toContain("D1 unavailable");
    expect(report!.refusedReason).toBeNull();
    expect(report!.report).toBeNull();
  });

  it(
    "expires the report when no approval arrives within the timeout",
    async () => {
      const step = new FakeStep("timeout");
      const runId = "rpt_test_expired";
      const outcome = await executeSalesReport(
        paramsFor(runId),
        step.asWorkflowStep(),
        deps(),
      );
      expect(outcome).toEqual({
        runId,
        status: "expired",
        reason:
          "No approval arrived within 3 days; the report expired and was not published.",
      });
      expect(step.events).toContain("wait:await-approval");
      expect(step.events).toContain("run:expire-report");
      expect(step.events).not.toContain("run:publish-report");

      const report = await getReport("org-a", runId, db.connectionString);
      expect(report!.status).toBe("expired");
      expect(report!.currentStep).toBe("expired");
      expect(report!.expiredReason).toContain("No approval arrived");
      expect(report!.approvedBy).toBeNull();
      expect(report!.publishedAt).toBeNull();
      // The computed report is kept, but it was never published.
      expect(report!.report?.totals).toEqual({
        revenue: 85,
        orders: 4,
        units: 11,
      });
    },
    120_000,
  );

  it(
    "refuses to publish when the approver is demoted between approval and publish",
    async () => {
      const step = new FakeStep({ payload: { approverId: "admin-1" } });
      const runId = "rpt_test_demoted";
      const outcome = await executeSalesReport(
        paramsFor(runId),
        step.asWorkflowStep(),
        deps(async (_orgId, userId) => ({
          role: userId === "admin-1" ? "member" : "member",
        })),
      );
      expect(outcome).toEqual({
        runId,
        status: "refused",
        reason:
          "The approver is no longer a company admin, so the report was not published.",
      });
      expect(step.events).toContain("run:publish-report");

      const report = await getReport("org-a", runId, db.connectionString);
      expect(report!.status).toBe("refused");
      expect(report!.currentStep).toBe("refused");
      expect(report!.refusedReason).toContain("no longer a company admin");
      expect(report!.approvedBy).toBeNull();
      expect(report!.publishedAt).toBeNull();
    },
    120_000,
  );

  it(
    "refuses to publish when the starter is removed between approval and publish",
    async () => {
      const step = new FakeStep();
      const runId = "rpt_test_starter_removed";
      let afterApproverCheck = false;
      const outcome = await executeSalesReport(
        paramsFor(runId),
        step.asWorkflowStep(),
        deps(async (_orgId, userId) => {
          if (userId === "admin-1") {
            afterApproverCheck = true;
            return { role: "admin" };
          }
          return afterApproverCheck ? null : { role: "member" };
        }),
      );
      expect(outcome).toEqual({
        runId,
        status: "refused",
        reason:
          "The user who started the report is no longer a member of this company, so the report was not published.",
      });

      const report = await getReport("org-a", runId, db.connectionString);
      expect(report!.status).toBe("refused");
      expect(report!.refusedReason).toContain("no longer a member");
      expect(report!.approvedBy).toBeNull();
      expect(report!.publishedAt).toBeNull();
    },
    120_000,
  );

  it(
    "refuses to publish when the approval event does not name an approver",
    async () => {
      const step = new FakeStep({ payload: {} });
      const runId = "rpt_test_bad_event";
      const outcome = await executeSalesReport(
        paramsFor(runId),
        step.asWorkflowStep(),
        deps(),
      );
      expect(outcome).toEqual({
        runId,
        status: "refused",
        reason:
          "The approval event did not name an approver, so the report was not published.",
      });
      const report = await getReport("org-a", runId, db.connectionString);
      expect(report!.status).toBe("refused");
      expect(report!.publishedAt).toBeNull();
    },
    120_000,
  );

  describe("start_sales_report and get_report_status", () => {
    const starter = {
      userId: "user-a",
      orgId: "org-a",
      role: "member",
      tier: "shared" as const,
    };

    it("saves a queued row and starts one Workflow instance with the tenant envelope", async () => {
      const created: Array<{ id: string; params: SalesReportParams }> = [];
      const result = await startSalesReport(
        starter,
        { year: 2025 },
        {
          requestId: "req-start-1",
          connectionString: db.connectionString,
          createInstance: async (options) => {
            created.push(options);
            return {};
          },
        },
      );
      expect(result.runId).toMatch(/^rpt_[0-9a-f-]{36}$/);
      expect(result).toEqual({
        runId: result.runId,
        year: 2025,
        status: "queued",
      });
      expect(created).toHaveLength(1);
      expect(created[0]!.id).toBe(result.runId);
      expect(created[0]!.params).toEqual({
        tenant: {
          orgId: "org-a",
          userId: "user-a",
          requestId: "req-start-1",
        },
        runId: result.runId,
        year: 2025,
      });

      const row = await getReport("org-a", result.runId, db.connectionString);
      expect(row).toMatchObject({
        runId: result.runId,
        userId: "user-a",
        requestId: "req-start-1",
        year: 2025,
        status: "queued",
        currentStep: "queued",
        pagesDone: 0,
        report: null,
      });
      expect(
        await getReportForUser(
          { orgId: "org-a", userId: "user-b" },
          result.runId,
          db.connectionString,
        ),
      ).toBeNull();
      expect(
        await getReport("org-b", result.runId, db.connectionString),
      ).toBeNull();
    });

    it("marks the row failed when the Workflow cannot be started", async () => {
      let attemptedId = "";
      await expect(
        startSalesReport(
          starter,
          { year: 2025 },
          {
            requestId: "req-start-fail",
            connectionString: db.connectionString,
            createInstance: async (options) => {
              attemptedId = options.id;
              throw new Error("workflow service unavailable");
            },
          },
        ),
      ).rejects.toThrow(/workflow service unavailable/);

      const row = await getReport("org-a", attemptedId, db.connectionString);
      expect(row!.status).toBe("failed");
      expect(row!.currentStep).toBe("start");
      expect(row!.error).toContain("workflow service unavailable");
    });

    it("shows the starter their own run with a short summary, and nobody else", async () => {
      const runId = "rpt_test_status";
      await ensureReport(
        {
          orgId: "org-a",
          runId,
          userId: "user-a",
          requestId: "req-status-1",
          year: 2025,
        },
        db.connectionString,
      );
      await recordOrderPage(
        { orgId: "org-a", runId, year: 2025, page: 0, cursor: null, limit: 200 },
        db.connectionString,
      );
      await finalizeSalesReport("org-a", runId, 2025, db.connectionString);

      const status = await getSalesReportStatus(
        { orgId: "org-a", userId: "user-a" },
        runId,
        {
          connectionString: db.connectionString,
          getInstanceStatus: async () => ({ status: "waiting", error: null }),
        },
      );
      expect(status).toMatchObject({
        runId,
        year: 2025,
        status: "awaiting_approval",
        currentStep: "awaiting_approval",
        pagesDone: 1,
        finished: false,
        error: null,
        refusedReason: null,
        expiredReason: null,
      });
      expect(status!.summary).toEqual({
        ordersCounted: 4,
        totals: { revenue: 85, orders: 4, units: 11 },
        topProduct: {
          productId: "p1",
          productName: "Coffee",
          units: 6,
          revenue: 60,
        },
        topCustomer: {
          customerId: "c1",
          customerName: "Alice",
          orders: 3,
          revenue: 75,
        },
      });

      // Another user in the same company and another company see nothing,
      // and the Workflow binding is never asked on their behalf.
      let asked = 0;
      const getInstanceStatus = async () => {
        asked++;
        return { status: "complete" };
      };
      expect(
        await getSalesReportStatus(
          { orgId: "org-a", userId: "user-b" },
          runId,
          { connectionString: db.connectionString, getInstanceStatus },
        ),
      ).toBeNull();
      expect(
        await getSalesReportStatus(
          { orgId: "org-b", userId: "user-a" },
          runId,
          { connectionString: db.connectionString, getInstanceStatus },
        ),
      ).toBeNull();
      expect(asked).toBe(0);
    }, 120_000);

    it("merges a Workflow error, tolerates a missing instance, and marks published runs finished", async () => {
      const runId = "rpt_test_status_errors";
      const started = await startSalesReport(
        starter,
        { year: 2025 },
        {
          requestId: "req-status-2",
          connectionString: db.connectionString,
          createInstance: async () => ({}),
        },
      );
      const errored = await getSalesReportStatus(
        { orgId: "org-a", userId: "user-a" },
        started.runId,
        {
          connectionString: db.connectionString,
          getInstanceStatus: async () => ({
            status: "errored",
            error: { name: "Error", message: "Neon timeout" },
          }),
        },
      );
      expect(errored).toMatchObject({
        runId: started.runId,
        status: "failed",
        finished: true,
        error: "Neon timeout",
      });

      const missing = await getSalesReportStatus(
        { orgId: "org-a", userId: "user-a" },
        started.runId,
        {
          connectionString: db.connectionString,
          getInstanceStatus: async () => null,
        },
      );
      expect(missing).toMatchObject({
        status: "queued",
        finished: false,
        error: null,
        summary: null,
      });

      // A published run: computed report still summarized, finished true.
      const publishedRunId = "rpt_test_published";
      const publishedOutcome = await executeSalesReport(
        paramsFor(publishedRunId),
        new FakeStep().asWorkflowStep(),
        deps(),
      );
      expect(publishedOutcome.status).toBe("published");
      const published = await getSalesReportStatus(
        { orgId: "org-a", userId: "user-a" },
        publishedRunId,
        {
          connectionString: db.connectionString,
          getInstanceStatus: async () => ({ status: "complete" }),
        },
      );
      expect(published).toMatchObject({
        runId: publishedRunId,
        status: "published",
        currentStep: "published",
        finished: true,
        error: null,
        expiredReason: null,
      });
      expect(published!.summary?.totals).toEqual({
        revenue: 85,
        orders: 4,
        units: 11,
      });
    }, 120_000);

    it("lets only an admin approve a run awaiting approval in their company", async () => {
      const runId = "rpt_test_approve";
      await ensureReport(
        {
          orgId: "org-a",
          runId,
          userId: "user-a",
          requestId: "req-approve-1",
          year: 2025,
        },
        db.connectionString,
      );
      await finalizeSalesReport("org-a", runId, 2025, db.connectionString);

      const admin = {
        userId: "admin-1",
        orgId: "org-a",
        role: "admin",
        tier: "shared" as const,
      };
      const sent: Array<{ runId: string; type: string; payload: unknown }> = [];
      const result = await approveReport(admin, runId, {
        connectionString: db.connectionString,
        sendEvent: async (event) => {
          sent.push(event);
        },
      });
      expect(result).toEqual({ runId, approvalSent: true });
      expect(sent).toEqual([
        {
          runId,
          type: "report_approval",
          payload: { approverId: "admin-1" },
        },
      ]);

      // A member of the same company cannot approve.
      await expect(
        approveReport({ ...admin, userId: "user-a", role: "member" }, runId, {
          connectionString: db.connectionString,
          sendEvent: async (event) => {
            sent.push(event);
          },
        }),
      ).rejects.toThrow(ReportPermissionError);

      // Another company's admin cannot find or approve this run.
      await expect(
        approveReport({ ...admin, orgId: "org-b" }, runId, {
          connectionString: db.connectionString,
          sendEvent: async (event) => {
            sent.push(event);
          },
        }),
      ).rejects.toThrow(ReportNotFoundError);

      // A missing run is not found, and a published run is not awaiting approval.
      await expect(
        approveReport(admin, "rpt_missing", {
          connectionString: db.connectionString,
          sendEvent: async (event) => {
            sent.push(event);
          },
        }),
      ).rejects.toThrow(ReportNotFoundError);
      await expect(
        approveReport(admin, "rpt_test_main", {
          connectionString: db.connectionString,
          sendEvent: async (event) => {
            sent.push(event);
          },
        }),
      ).rejects.toThrow(ReportStateError);

      // A failed send leaves the run as it was and gives a recoverable error.
      await expect(
        approveReport(admin, runId, {
          connectionString: db.connectionString,
          sendEvent: async () => {
            throw new Error("instance not found");
          },
        }),
      ).rejects.toThrow(ReportStateError);
      expect(sent).toHaveLength(1);
    }, 120_000);
  });
});
