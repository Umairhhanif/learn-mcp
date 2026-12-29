import type { Client } from "pg";
import { z } from "zod";
import { forTenant } from "./tenant-db";

// One sales report job, as stored in the reports table. Tools and Workflow
// steps read and update the same row, keyed by (org_id, run_id).
export type ReportStatus =
  | "queued"
  | "running"
  | "input_required"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "expired"
  | "failed"
  | "cancelled";

// The shapes saved in report_parts and reports.report. Step results stay
// small: raw orders are never kept in a Workflow step result, only these
// summaries keyed to the run in Neon.
export const MonthlyTotalSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  revenue: z.number().describe("Revenue in PKR"),
  orders: z.number().int().nonnegative(),
});
export type MonthlyTotal = z.infer<typeof MonthlyTotalSchema>;

export const ProductTotalSchema = z.object({
  productId: z.string(),
  productName: z.string(),
  units: z.number().int().nonnegative(),
  revenue: z.number().describe("Revenue in PKR"),
});
export type ProductTotal = z.infer<typeof ProductTotalSchema>;

export const CustomerTotalSchema = z.object({
  customerId: z.string(),
  customerName: z.string(),
  orders: z.number().int().nonnegative(),
  revenue: z.number().describe("Revenue in PKR"),
});
export type CustomerTotal = z.infer<typeof CustomerTotalSchema>;

export const SalesReportSchema = z.object({
  year: z.number().int(),
  // Older saved reports predate multi-month reports and covered 12 months.
  months: z.number().int().min(1).max(24).default(12),
  currency: z.literal("PKR").default("PKR"),
  ordersCounted: z.number().int().nonnegative(),
  totals: z.object({
    revenue: z.number().describe("Revenue in PKR"),
    orders: z.number().int().nonnegative(),
    units: z.number().int().nonnegative(),
  }),
  byMonth: z.array(MonthlyTotalSchema),
  topProducts: z.array(ProductTotalSchema),
  topCustomers: z.array(CustomerTotalSchema),
});
export type SalesReport = z.infer<typeof SalesReportSchema>;

// One page's contribution: totals over that page's orders only.
export const ReportPartSchema = z.object({
  ordersCount: z.number().int().nonnegative(),
  byMonth: z.array(MonthlyTotalSchema),
  byProduct: z.array(ProductTotalSchema),
  byCustomer: z.array(CustomerTotalSchema),
});
export type ReportPart = z.infer<typeof ReportPartSchema>;

export const TOP_PRODUCTS = 20;
export const TOP_CUSTOMERS = 20;
export const ORDERS_PER_PAGE = 200;

export type ReportRecord = {
  runId: string;
  userId: string;
  requestId: string;
  year: number;
  months: number;
  status: ReportStatus;
  currentStep: string;
  pagesDone: number;
  error: string | null;
  refusedReason: string | null;
  expiredReason: string | null;
  cancelledReason: string | null;
  approvedBy: string | null;
  publishedAt: string | null;
  report: SalesReport | null;
  createdAt: string;
  updatedAt: string;
};

type ReportRow = {
  run_id: string;
  user_id: string;
  request_id: string;
  year: number;
  months: number;
  status: ReportStatus;
  current_step: string;
  pages_done: number;
  error: string | null;
  refused_reason: string | null;
  expired_reason: string | null;
  cancelled_reason: string | null;
  approved_by: string | null;
  published_at: Date | string | null;
  report: unknown;
  created_at: Date | string;
  updated_at: Date | string;
};

const REPORT_COLUMNS = `run_id, user_id, request_id, year, months, status,
  current_step, pages_done, error, refused_reason, expired_reason,
  cancelled_reason, approved_by, published_at, report, created_at, updated_at`;

// Statements are grouped here and exported so test/query-review.spec.ts can
// check every business query names org_id, even though row-level security
// also enforces it.
export const REPORT_SQL = {
  ensure: `INSERT INTO reports (org_id, run_id, user_id, request_id, year, months)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (org_id, run_id) DO NOTHING`,
  get: `SELECT ${REPORT_COLUMNS} FROM reports
    WHERE org_id = $1 AND run_id = $2`,
  getForUser: `SELECT ${REPORT_COLUMNS} FROM reports
    WHERE org_id = $1 AND run_id = $2 AND user_id = $3`,
  startRunning: `UPDATE reports
    SET status = 'running', current_step = $3, updated_at = now()
    WHERE org_id = $1 AND run_id = $2 AND status IN ('queued', 'running')
    RETURNING run_id`,
  // One page of orders for a year, in a stable keyset order. The cursor is
  // (order_date, order_id), so a page retry resumes from the same place.
  pageOrders: `SELECT o.order_id, o.order_date::text AS order_date
    FROM orders o
    WHERE o.org_id = $1
      AND o.order_date >= $2::date
      AND o.order_date < $3::date
      AND ($4::date IS NULL OR (o.order_date, o.order_id) > ($4::date, $5::text))
    ORDER BY o.order_date, o.order_id
    LIMIT $6`,
  pageMonthly: `SELECT
      to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
      round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue,
      count(DISTINCT o.order_id)::integer AS order_count
    FROM orders o
    JOIN order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = $1 AND o.order_id = ANY($2::text[])
    GROUP BY date_trunc('month', o.order_date)
    ORDER BY date_trunc('month', o.order_date)`,
  pageProducts: `SELECT
      p.product_id AS "productId",
      p.product_name AS "productName",
      sum(oi.quantity)::integer AS units,
      round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
    FROM order_items oi
    JOIN products p
      ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    WHERE oi.org_id = $1 AND oi.order_id = ANY($2::text[])
    GROUP BY p.org_id, p.product_id, p.product_name
    ORDER BY revenue DESC, p.product_name`,
  pageCustomers: `SELECT
      c.customer_id AS "customerId",
      c.customer_name AS "customerName",
      count(DISTINCT oi.order_id)::integer AS orders,
      round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
    FROM order_items oi
    JOIN orders o
      ON o.org_id = oi.org_id AND o.order_id = oi.order_id
    JOIN customers c
      ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    WHERE oi.org_id = $1 AND oi.order_id = ANY($2::text[])
    GROUP BY c.org_id, c.customer_id, c.customer_name
    ORDER BY revenue DESC, c.customer_name`,
  savePart: `INSERT INTO report_parts
      (org_id, run_id, page, orders_count, partial)
    VALUES ($1, $2, $3, $4, $5::jsonb)
    ON CONFLICT (org_id, run_id, page) DO UPDATE SET
      orders_count = EXCLUDED.orders_count,
      partial = EXCLUDED.partial,
      updated_at = now()`,
  progress: `UPDATE reports
    SET pages_done = GREATEST(pages_done, $3),
        current_step = $4,
        status = CASE WHEN status = 'queued' THEN 'running' ELSE status END,
        updated_at = now()
    WHERE org_id = $1 AND run_id = $2
      AND status NOT IN ('published', 'refused', 'expired', 'failed', 'cancelled')`,
  step: `UPDATE reports
    SET current_step = $3, updated_at = now()
    WHERE org_id = $1 AND run_id = $2
      AND status NOT IN ('published', 'refused', 'expired', 'failed', 'cancelled')`,
  requestConfirmation: `UPDATE reports
    SET status = 'input_required',
        current_step = 'awaiting_confirmation',
        updated_at = now()
    WHERE org_id = $1 AND run_id = $2
      AND status IN ('queued', 'running')
    RETURNING run_id`,
  // Idempotent while the task is waiting or already resumed by tasks/update.
  resumeConfirmation: `UPDATE reports
    SET status = 'running',
        current_step = $3,
        updated_at = now()
    WHERE org_id = $1 AND run_id = $2
      AND status IN ('input_required', 'running')
    RETURNING run_id`,
  cancel: `UPDATE reports
    SET status = 'cancelled',
        cancelled_reason = $3,
        current_step = 'cancelled',
        updated_at = now()
    WHERE org_id = $1 AND run_id = $2
      AND status NOT IN ('published', 'refused', 'expired', 'failed', 'cancelled')
    RETURNING ${REPORT_COLUMNS}`,
  parts: `SELECT page, orders_count, partial FROM report_parts
    WHERE org_id = $1 AND run_id = $2
    ORDER BY page`,
  saveReport: `UPDATE reports
    SET report = $3::jsonb,
        status = 'awaiting_approval',
        current_step = 'awaiting_approval',
        updated_at = now()
    WHERE org_id = $1 AND run_id = $2
      AND status IN ('queued', 'running', 'input_required', 'awaiting_approval')
    RETURNING ${REPORT_COLUMNS}`,
  refuse: `UPDATE reports
    SET status = 'refused',
        refused_reason = $3,
        current_step = 'refused',
        updated_at = now()
    WHERE org_id = $1 AND run_id = $2
      AND status IN ('queued', 'running', 'input_required', 'awaiting_approval')
    RETURNING run_id`,
  expire: `UPDATE reports
    SET status = 'expired',
        expired_reason = $3,
        current_step = 'expired',
        updated_at = now()
    WHERE org_id = $1 AND run_id = $2
      AND status IN ('queued', 'running', 'input_required', 'awaiting_approval')
    RETURNING run_id`,
  // Conditional publish: only a run still awaiting approval becomes published,
  // so a retried publish step can never publish twice or overwrite a refusal.
  publish: `UPDATE reports
    SET status = 'published',
        approved_by = $3,
        published_at = now(),
        current_step = 'published',
        updated_at = now()
    WHERE org_id = $1 AND run_id = $2
      AND status = 'awaiting_approval'
    RETURNING ${REPORT_COLUMNS}`,
  fail: `UPDATE reports
    SET status = 'failed',
        error = $4,
        current_step = $3,
        updated_at = now()
    WHERE org_id = $1 AND run_id = $2
      AND status NOT IN ('published', 'refused', 'expired', 'failed', 'cancelled')
    RETURNING run_id`,
} as const;

export type OrderCursor = {
  orderDate: string;
  orderId: string;
};

export type OrderPageResult = {
  page: number;
  ordersInPage: number;
  hasMore: boolean;
  nextCursor: OrderCursor | null;
};

function rowToReport(row: ReportRow): ReportRecord {
  return {
    runId: row.run_id,
    userId: row.user_id,
    requestId: row.request_id,
    year: row.year,
    months: row.months,
    status: row.status,
    currentStep: row.current_step,
    pagesDone: row.pages_done,
    error: row.error,
    refusedReason: row.refused_reason,
    expiredReason: row.expired_reason,
    cancelledReason: row.cancelled_reason,
    approvedBy: row.approved_by,
    publishedAt: row.published_at
      ? new Date(row.published_at).toISOString()
      : null,
    report:
      row.report === null || row.report === undefined
        ? null
        : SalesReportSchema.parse(row.report),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

// Sum the page parts into the final report. Pure and deterministic: the same
// parts always produce the same report, so re-running the compute step cannot
// change the saved result.
export function combineReportParts(
  year: number,
  parts: ReportPart[],
  monthsCovered = 12,
): SalesReport {
  const months = new Map<string, { revenue: number; orders: number }>();
  const products = new Map<string, ProductTotal>();
  const customers = new Map<string, CustomerTotal>();
  let ordersCounted = 0;

  for (const part of parts) {
    ordersCounted += part.ordersCount;

    for (const row of part.byMonth) {
      const current = months.get(row.month) ?? { revenue: 0, orders: 0 };
      current.revenue += row.revenue;
      current.orders += row.orders;
      months.set(row.month, current);
    }

    for (const row of part.byProduct) {
      const current =
        products.get(row.productId) ??
        ({ ...row, units: 0, revenue: 0 } satisfies ProductTotal);
      current.units += row.units;
      current.revenue += row.revenue;
      products.set(row.productId, current);
    }

    for (const row of part.byCustomer) {
      const current =
        customers.get(row.customerId) ??
        ({ ...row, orders: 0, revenue: 0 } satisfies CustomerTotal);
      current.orders += row.orders;
      current.revenue += row.revenue;
      customers.set(row.customerId, current);
    }
  }

  const byMonth = [...months.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, totals]) => ({
      month,
      revenue: round2(totals.revenue),
      orders: totals.orders,
    }));

  const allProducts = [...products.values()].map((product) => ({
    ...product,
    revenue: round2(product.revenue),
  }));
  const allCustomers = [...customers.values()].map((customer) => ({
    ...customer,
    revenue: round2(customer.revenue),
  }));

  // Totals are taken before top-N truncation, so the report's grand totals
  // still cover every product and customer in the year.
  const revenue = round2(
    allProducts.reduce((sum, product) => sum + product.revenue, 0),
  );
  const units = allProducts.reduce((sum, product) => sum + product.units, 0);

  const topProducts = [...allProducts]
    .sort(
      (a, b) =>
        b.revenue - a.revenue ||
        a.productName.localeCompare(b.productName) ||
        a.productId.localeCompare(b.productId),
    )
    .slice(0, TOP_PRODUCTS);
  const topCustomers = [...allCustomers]
    .sort(
      (a, b) =>
        b.revenue - a.revenue ||
        a.customerName.localeCompare(b.customerName) ||
        a.customerId.localeCompare(b.customerId),
    )
    .slice(0, TOP_CUSTOMERS);

  return {
    year,
    months: monthsCovered,
    currency: "PKR",
    ordersCounted,
    totals: { revenue, orders: ordersCounted, units },
    byMonth,
    topProducts,
    topCustomers,
  };
}

/** Make sure the run has a reports row; safe when the tool already created it. */
export async function ensureReport(
  input: {
    orgId: string;
    runId: string;
    userId: string;
    requestId: string;
    year: number;
    months?: number;
  },
  connectionString?: string,
): Promise<void> {
  await forTenant(
    input.orgId,
    async (client: Client) => {
      await client.query(REPORT_SQL.ensure, [
        input.orgId,
        input.runId,
        input.userId,
        input.requestId,
        input.year,
        input.months ?? 12,
      ]);
    },
    connectionString,
  );
}

export async function getReport(
  orgId: string,
  runId: string,
  connectionString?: string,
): Promise<ReportRecord | null> {
  return forTenant(
    orgId,
    async (client: Client) => {
      const { rows } = await client.query<ReportRow>(REPORT_SQL.get, [
        orgId,
        runId,
      ]);
      return rows[0] ? rowToReport(rows[0]) : null;
    },
    connectionString,
  );
}

/** Read one report inside the caller's company, only if this user started it. */
export async function getReportForUser(
  tenant: { orgId: string; userId: string },
  runId: string,
  connectionString?: string,
): Promise<ReportRecord | null> {
  return forTenant(
    tenant.orgId,
    async (client: Client) => {
      const { rows } = await client.query<ReportRow>(REPORT_SQL.getForUser, [
        tenant.orgId,
        runId,
        tenant.userId,
      ]);
      return rows[0] ? rowToReport(rows[0]) : null;
    },
    connectionString,
  );
}

/** Move a queued run to running; false when it already moved on or is absent. */
export async function markReportRunning(
  orgId: string,
  runId: string,
  currentStep: string,
  connectionString?: string,
): Promise<boolean> {
  return forTenant(
    orgId,
    async (client: Client) => {
      const { rowCount } = await client.query(REPORT_SQL.startRunning, [
        orgId,
        runId,
        currentStep,
      ]);
      return (rowCount ?? 0) > 0;
    },
    connectionString,
  );
}

/**
 * Read one page of a year's orders, aggregate it by month, product and
 * customer, and save that page's part keyed by (org, run, page). Re-running
 * the same page replaces the same part and moves the cursor no differently,
 * so a retry never duplicates orders or totals.
 */
export async function recordOrderPage(
  input: {
    orgId: string;
    runId: string;
    year: number;
    page: number;
    cursor: OrderCursor | null;
    limit?: number;
    months?: number;
  },
  connectionString?: string,
): Promise<OrderPageResult> {
  if (input.page < 0 || !Number.isInteger(input.page)) {
    throw new Error("page must be a non-negative integer");
  }
  const limit = input.limit ?? ORDERS_PER_PAGE;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("page limit must be a positive integer");
  }
  const months = input.months ?? 12;
  if (!Number.isInteger(months) || months < 1 || months > 24) {
    throw new Error("months must be between 1 and 24");
  }
  const from = `${input.year}-01-01`;
  // Date.UTC rolls months past 12 into the next year(s), so 18 months from
  // 2024 ends at 2025-07-01.
  const to = new Date(Date.UTC(input.year, months, 1)).toISOString().slice(0, 10);
  const cursorDate = input.cursor?.orderDate ?? null;
  const cursorId = input.cursor?.orderId ?? null;

  return forTenant(
    input.orgId,
    async (client: Client) => {
      // Fetch one extra row so we know whether another page exists without
      // running an extra empty request.
      const page = await client.query<{ order_id: string; order_date: string }>(
        REPORT_SQL.pageOrders,
        [
          input.orgId,
          from,
          to,
          cursorDate,
          cursorId,
          limit + 1,
        ],
      );
      const hasMore = page.rows.length > limit;
      const pageRows = hasMore ? page.rows.slice(0, limit) : page.rows;
      const orderIds = pageRows.map((row) => row.order_id);

      let partial: ReportPart;
      if (orderIds.length === 0) {
        partial = {
          ordersCount: 0,
          byMonth: [],
          byProduct: [],
          byCustomer: [],
        };
      } else {
        const monthly = await client.query<{
          month: string;
          revenue: number;
          order_count: number;
        }>(REPORT_SQL.pageMonthly, [input.orgId, orderIds]);
        const products = await client.query<ProductTotal>(
          REPORT_SQL.pageProducts,
          [input.orgId, orderIds],
        );
        const customers = await client.query<CustomerTotal>(
          REPORT_SQL.pageCustomers,
          [input.orgId, orderIds],
        );
        partial = ReportPartSchema.parse({
          ordersCount: orderIds.length,
          byMonth: monthly.rows.map((row) => ({
            month: row.month,
            revenue: row.revenue,
            orders: row.order_count,
          })),
          byProduct: products.rows,
          byCustomer: customers.rows,
        });
      }

      const checked = ReportPartSchema.parse(partial);
      const last = pageRows[pageRows.length - 1];
      const nextCursor =
        hasMore && last
          ? { orderDate: last.order_date, orderId: last.order_id }
          : null;

      await client.query(REPORT_SQL.savePart, [
        input.orgId,
        input.runId,
        input.page,
        checked.ordersCount,
        JSON.stringify(checked),
      ]);
      await client.query(REPORT_SQL.progress, [
        input.orgId,
        input.runId,
        input.page + 1,
        `loading orders (page ${input.page + 1})`,
      ]);

      return {
        page: input.page,
        ordersInPage: checked.ordersCount,
        hasMore,
        nextCursor,
      };
    },
    connectionString,
  );
}

/**
 * Combine every saved page part and write the final report row. Re-reading all
 * parts and replacing the same row makes a retry produce the same report.
 */
export async function finalizeSalesReport(
  orgId: string,
  runId: string,
  year: number,
  connectionString?: string,
  months = 12,
): Promise<SalesReport> {
  return forTenant(
    orgId,
    async (client: Client) => {
      const { rows } = await client.query<{
        page: number;
        orders_count: number;
        partial: unknown;
      }>(REPORT_SQL.parts, [orgId, runId]);
      const parts = rows.map((row) => ReportPartSchema.parse(row.partial));
      const report = combineReportParts(year, parts, months);

      const saved = await client.query<ReportRow>(REPORT_SQL.saveReport, [
        orgId,
        runId,
        JSON.stringify(report),
      ]);
      if ((saved.rowCount ?? 0) === 0) {
        throw new Error(
          "This report run is no longer accepting a computed report.",
        );
      }
      return report;
    },
    connectionString,
  );
}

/** Record which named Workflow step a run is on, for task progress. */
export async function setReportProgress(
  orgId: string,
  runId: string,
  currentStep: string,
  connectionString?: string,
): Promise<boolean> {
  return forTenant(
    orgId,
    async (client: Client) => {
      const { rowCount } = await client.query(REPORT_SQL.step, [
        orgId,
        runId,
        currentStep,
      ]);
      return (rowCount ?? 0) > 0;
    },
    connectionString,
  );
}

/** Pause a large report in input_required until the user confirms it. */
export async function requestReportConfirmation(
  orgId: string,
  runId: string,
  connectionString?: string,
): Promise<boolean> {
  return forTenant(
    orgId,
    async (client: Client) => {
      const { rowCount } = await client.query(REPORT_SQL.requestConfirmation, [
        orgId,
        runId,
      ]);
      return (rowCount ?? 0) > 0;
    },
    connectionString,
  );
}

/**
 * Move a confirmed run back to running. Safe when tasks/update already
 * resumed the row, so a replayed Workflow step cannot get stuck.
 */
export async function resumeReportConfirmation(
  orgId: string,
  runId: string,
  currentStep: string,
  connectionString?: string,
): Promise<boolean> {
  return forTenant(
    orgId,
    async (client: Client) => {
      const { rowCount } = await client.query(REPORT_SQL.resumeConfirmation, [
        orgId,
        runId,
        currentStep,
      ]);
      return (rowCount ?? 0) > 0;
    },
    connectionString,
  );
}

/**
 * Cancel a task's report if it has not finished. Published, refused, expired
 * and failed runs keep their status, so a late cancel acknowledgement cannot
 * rewrite a finished result.
 */
export async function cancelReport(
  orgId: string,
  runId: string,
  reason: string,
  connectionString?: string,
): Promise<ReportRecord | null> {
  return forTenant(
    orgId,
    async (client: Client) => {
      const { rows } = await client.query<ReportRow>(REPORT_SQL.cancel, [
        orgId,
        runId,
        reason.slice(0, 1000),
      ]);
      return rows[0] ? rowToReport(rows[0]) : null;
    },
    connectionString,
  );
}

export async function refuseReport(
  orgId: string,
  runId: string,
  reason: string,
  connectionString?: string,
): Promise<boolean> {
  return forTenant(
    orgId,
    async (client: Client) => {
      const { rowCount } = await client.query(REPORT_SQL.refuse, [
        orgId,
        runId,
        reason,
      ]);
      return (rowCount ?? 0) > 0;
    },
    connectionString,
  );
}

export async function expireReport(
  orgId: string,
  runId: string,
  reason: string,
  connectionString?: string,
): Promise<boolean> {
  return forTenant(
    orgId,
    async (client: Client) => {
      const { rowCount } = await client.query(REPORT_SQL.expire, [
        orgId,
        runId,
        reason,
      ]);
      return (rowCount ?? 0) > 0;
    },
    connectionString,
  );
}

/**
 * Publish a run that is still awaiting approval. Returns the published row,
 * or null when the run has already moved on (published, refused, expired),
 * so a retried publish step never publishes twice.
 */
export async function publishReport(
  orgId: string,
  runId: string,
  approverId: string,
  connectionString?: string,
): Promise<ReportRecord | null> {
  return forTenant(
    orgId,
    async (client: Client) => {
      const { rows } = await client.query<ReportRow>(REPORT_SQL.publish, [
        orgId,
        runId,
        approverId,
      ]);
      return rows[0] ? rowToReport(rows[0]) : null;
    },
    connectionString,
  );
}

export async function failReport(
  orgId: string,
  runId: string,
  error: string,
  failedStep = "failed",
  connectionString?: string,
): Promise<boolean> {
  return forTenant(
    orgId,
    async (client: Client) => {
      const { rowCount } = await client.query(REPORT_SQL.fail, [
        orgId,
        runId,
        failedStep,
        error.slice(0, 1000),
      ]);
      return (rowCount ?? 0) > 0;
    },
    connectionString,
  );
}
