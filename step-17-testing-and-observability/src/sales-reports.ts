import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  CustomerTotalSchema,
  ensureReport,
  failReport,
  getReport,
  getReportForUser,
  ProductTotalSchema,
  type ReportRecord,
  type ReportStatus,
  type SalesReport,
} from "./db/reports";
import {
  REPORT_APPROVAL_EVENT,
  REPORT_ROLES,
  SalesReportParamsSchema,
  type SalesReportParams,
} from "./sales-report-workflow";
import { withSpan } from "./observability";
import { redactError, redactSecrets } from "./redact";
import { UNTRUSTED_DATA_NOTE } from "./security";
import { isCompanyAdmin, tenantEnvelope, type Tenant } from "./tenant";

// Input checks and output shapes for the two report tools. The tools take a
// year and a run ID; the company and user always come from the verified token.
const ReportYearSchema = z
  .number()
  .int()
  .min(2000, "year must be between 2000 and 2100.")
  .max(2100, "year must be between 2000 and 2100.")
  .describe(
    "Calendar year to report on, for example 2025. Counts orders dated 1 January to 31 December of that year.",
  );

export const StartSalesReportInputSchema = z
  .object({
    year: ReportYearSchema,
  })
  .strict();
export type StartSalesReportInput = z.infer<
  typeof StartSalesReportInputSchema
>;

// The task-based tool can ask for more than a year in one report. Anything
// over 12 months pauses in input_required for the user's confirmation.
export const GenerateSalesReportInputSchema = z
  .object({
    year: ReportYearSchema,
    months: z
      .number()
      .int()
      .min(1, "months must be between 1 and 24.")
      .max(24, "months must be between 1 and 24.")
      .default(12)
      .describe(
        "How many months of orders to report on, starting 1 January of year. Defaults to 12 (one calendar year); more than 12 pauses for the user's confirmation.",
      ),
  })
  .strict();
export type GenerateSalesReportInput = z.infer<
  typeof GenerateSalesReportInputSchema
>;

/** Internal input accepted by the shared start function for both tools. */
export type SalesReportRequestInput = StartSalesReportInput & {
  months?: number;
};

export const StartSalesReportOutputSchema = z.object({
  runId: z
    .string()
    .describe("Run ID to check later with get_report_status"),
  year: z.number().int(),
  status: z.literal("queued"),
});
export type StartSalesReportOutput = z.infer<
  typeof StartSalesReportOutputSchema
>;

export const GetReportStatusInputSchema = z
  .object({
    runId: z
      .string()
      .trim()
      .min(1, "runId is required.")
      .max(100, "runId is too long.")
      .describe("The run ID returned by start_sales_report"),
  })
  .strict();
export type GetReportStatusInput = z.infer<
  typeof GetReportStatusInputSchema
>;

// The report's headline numbers, small enough to return in a status call
// instead of the whole saved report.
export const ReportSummarySchema = z.object({
  currency: z.literal("PKR").default("PKR"),
  ordersCounted: z.number().int().nonnegative(),
  totals: z.object({
    revenue: z.number().describe("Revenue in PKR"),
    orders: z.number().int().nonnegative(),
    units: z.number().int().nonnegative(),
  }),
  topProduct: ProductTotalSchema.nullable(),
  topCustomer: CustomerTotalSchema.nullable(),
});
export type ReportSummary = z.infer<typeof ReportSummarySchema>;

export const ReportStatusSchema = z.enum([
  "queued",
  "running",
  "input_required",
  "awaiting_approval",
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
]);

export const ApproveReportInputSchema = GetReportStatusInputSchema;
export type ApproveReportInput = z.infer<typeof ApproveReportInputSchema>;

export const ApproveReportOutputSchema = z.object({
  runId: z.string(),
  approvalSent: z.literal(true),
});
export type ApproveReportOutput = z.infer<typeof ApproveReportOutputSchema>;

export const GetReportStatusOutputSchema = z.object({
  runId: z.string(),
  year: z.number().int(),
  months: z.number().int(),
  status: ReportStatusSchema,
  currentStep: z.string(),
  pagesDone: z.number().int().nonnegative(),
  finished: z.boolean(),
  error: z.string().nullable(),
  refusedReason: z.string().nullable(),
  expiredReason: z.string().nullable(),
  cancelledReason: z.string().nullable(),
  summary: ReportSummarySchema.nullable(),
});
export type GetReportStatusOutput = z.infer<
  typeof GetReportStatusOutputSchema
>;

/** A report problem the model or user can fix by changing the input. */
export class ReportInputError extends Error {}

/** The caller's company role does not allow this report action. */
export class ReportPermissionError extends Error {}

/** No report with that run ID exists in this company. */
export class ReportNotFoundError extends Error {}

/** The report run exists but is not in a state where this action applies. */
export class ReportStateError extends Error {}

export function newReportRunId(): string {
  return `rpt_${crypto.randomUUID()}`;
}

export function summarizeReport(report: SalesReport): ReportSummary {
  return {
    currency: report.currency,
    ordersCounted: report.ordersCounted,
    totals: report.totals,
    topProduct: report.topProducts[0] ?? null,
    topCustomer: report.topCustomers[0] ?? null,
  };
}

// What one Workflow instance reports about itself. Only the status and a
// short error text are kept; the saved report lives in Neon, not here.
export type SalesReportWorkflowStatus = {
  status: string;
  error?: { name?: string; message?: string } | null;
};

export type ReportInstanceCreator = (options: {
  id: string;
  params: SalesReportParams;
}) => Promise<unknown>;

async function defaultCreateInstance(options: {
  id: string;
  params: SalesReportParams;
}): Promise<unknown> {
  return withSpan(
    "workflow.create sales-report",
    { "workflow.name": "sales-report", "report.run_id": options.id },
    async () => {
      const workflow = env.REPORT_WORKFLOW;
      if (!workflow) {
        throw new Error("REPORT_WORKFLOW binding is not configured");
      }
      return workflow.create(options);
    },
  );
}

async function defaultGetInstanceStatus(
  runId: string,
): Promise<SalesReportWorkflowStatus | null> {
  return withSpan(
    "workflow.status sales-report",
    { "workflow.name": "sales-report", "report.run_id": runId },
    async () => {
      try {
        const workflow = env.REPORT_WORKFLOW;
        if (!workflow) return null;
        const instance = await workflow.get(runId);
        const status = await instance.status();
        return { status: status.status, error: status.error ?? null };
      } catch {
        // After its retention window an instance is gone, while the reports row
        // in Neon stays. The saved row is still enough to answer.
        return null;
      }
    },
  );
}

/** Stop the Workflow instance behind a task that the user cancelled. */
export async function terminateReportInstance(runId: string): Promise<void> {
  await withSpan(
    "workflow.terminate sales-report",
    { "workflow.name": "sales-report", "report.run_id": runId },
    async () => {
      const workflow = env.REPORT_WORKFLOW;
      if (!workflow) {
        throw new Error("REPORT_WORKFLOW binding is not configured");
      }
      const instance = await workflow.get(runId);
      await instance.terminate();
    },
  );
}

export type StartSalesReportDeps = {
  requestId?: string;
  connectionString?: string;
  createInstance?: ReportInstanceCreator;
};

/**
 * Create the reports row for the signed-in user, then start one Workflow
 * instance with that row's ID and the tenant envelope. Returns straight away;
 * the Workflow does the reading and waits in durable steps.
 */
export async function startSalesReport(
  tenant: Tenant,
  rawInput: SalesReportRequestInput,
  options: StartSalesReportDeps = {},
): Promise<StartSalesReportOutput> {
  if (!REPORT_ROLES.has(tenant.role)) {
    throw new ReportInputError(
      `Your role ("${tenant.role}") may not start a sales report. Only company members, admins and owners can start one.`,
    );
  }
  const parsed = StartSalesReportInputSchema.safeParse({
    year: rawInput.year,
  });
  if (!parsed.success) {
    throw new ReportInputError(
      parsed.error.issues[0]?.message ??
        "year must be between 2000 and 2100.",
    );
  }
  const months = rawInput.months ?? 12;
  if (!Number.isInteger(months) || months < 1 || months > 24) {
    throw new ReportInputError("months must be between 1 and 24.");
  }
  const { year } = parsed.data;
  const requestId = options.requestId ?? crypto.randomUUID();
  const runId = newReportRunId();
  const envelope = tenantEnvelope(tenant, requestId);
  const params = SalesReportParamsSchema.parse({
    tenant: envelope,
    runId,
    year,
    months,
  });

  // Save the row first: the Workflow's prepare step is an upsert, and a status
  // check can already find the run even before the first step runs.
  await ensureReport(
    {
      orgId: tenant.orgId,
      runId,
      userId: tenant.userId,
      requestId,
      year,
      months,
    },
    options.connectionString,
  );

  try {
    const create = options.createInstance ?? defaultCreateInstance;
    await create({ id: runId, params });
  } catch (error) {
    const detail = redactError(error);
    const reason = `Could not start the report workflow: ${detail}`.slice(
      0,
      1000,
    );
    // Never leave a row stuck in queued when no Workflow will run for it.
    await failReport(
      tenant.orgId,
      runId,
      reason,
      "start",
      options.connectionString,
    ).catch(() => undefined);
    console.error(`Could not start report ${runId}: ${detail}`);
    throw error;
  }

  return { runId, year, status: "queued" };
}

export type GetSalesReportStatusDeps = {
  connectionString?: string;
  getInstanceStatus?: (
    runId: string,
  ) => Promise<SalesReportWorkflowStatus | null>;
};

/**
 * Status of one report run started by the signed-in user in this company.
 * Another user's run (even in the same company) and another company's run are
 * returned as null. The Workflow instance is only asked about after the
 * company-scoped, user-scoped row has been found.
 */
export async function getSalesReportStatus(
  tenant: Pick<Tenant, "orgId" | "userId">,
  rawRunId: string,
  options: GetSalesReportStatusDeps = {},
): Promise<GetReportStatusOutput | null> {
  const parsed = GetReportStatusInputSchema.safeParse({ runId: rawRunId });
  if (!parsed.success) return null;
  const record = await getReportForUser(
    { orgId: tenant.orgId, userId: tenant.userId },
    parsed.data.runId,
    options.connectionString,
  );
  if (!record) return null;
  return reportStatusFromRecord(record, options);
}

/**
 * Merge one company- and user-scoped report row with its Workflow instance's
 * status. Tools and Tasks read the same durable state, so any Worker copy
 * answers alike.
 */
export async function reportStatusFromRecord(
  record: ReportRecord,
  options: Pick<GetSalesReportStatusDeps, "getInstanceStatus"> = {},
): Promise<GetReportStatusOutput> {
  let workflowStatus: SalesReportWorkflowStatus | null = null;
  try {
    const readStatus = options.getInstanceStatus ?? defaultGetInstanceStatus;
    workflowStatus = await readStatus(record.runId);
  } catch {
    workflowStatus = null;
  }

  const stillWorking =
    record.status === "queued" ||
    record.status === "running" ||
    record.status === "input_required";
  const instanceFailed =
    workflowStatus !== null &&
    (workflowStatus.status === "errored" ||
      workflowStatus.status === "terminated");
  const status: ReportStatus =
    stillWorking && instanceFailed ? "failed" : record.status;
  const workflowError = workflowStatus?.error?.message
    ? redactSecrets(workflowStatus.error.message)
    : null;
  const error =
    record.error ??
    (stillWorking && instanceFailed
      ? (workflowError ??
        `The report workflow ended with status "${workflowStatus!.status}".`)
      : null);

  return {
    runId: record.runId,
    year: record.year,
    months: record.months,
    status,
    currentStep: record.currentStep,
    pagesDone: record.pagesDone,
    finished:
      status !== "queued" &&
      status !== "running" &&
      status !== "input_required" &&
      status !== "awaiting_approval",
    error,
    refusedReason: record.refusedReason,
    expiredReason: record.expiredReason,
    cancelledReason: record.cancelledReason,
    summary: record.report ? summarizeReport(record.report) : null,
  };
}

export type ReportEventSender = (options: {
  runId: string;
  type: string;
  payload: unknown;
}) => Promise<void>;

export async function sendReportEvent(options: {
  runId: string;
  type: string;
  payload: unknown;
}): Promise<void> {
  await withSpan(
    "workflow.send_event sales-report",
    {
      "workflow.name": "sales-report",
      "report.run_id": options.runId,
      "workflow.event.type": options.type,
    },
    async () => {
      const workflow = env.REPORT_WORKFLOW;
      if (!workflow) {
        throw new Error("REPORT_WORKFLOW binding is not configured");
      }
      const instance = await workflow.get(options.runId);
      await instance.sendEvent({ type: options.type, payload: options.payload });
    },
  );
}

export type ApproveReportDeps = {
  connectionString?: string;
  sendEvent?: ReportEventSender;
};

/**
 * Send the approval event to a report run waiting in this company. Only an
 * owner or admin may approve. The run must belong to the caller's company and
 * still be awaiting approval; the Workflow re-checks the approver's and
 * starter's roles in D1 right before publishing.
 */
export async function approveReport(
  tenant: Tenant,
  rawRunId: string,
  options: ApproveReportDeps = {},
): Promise<ApproveReportOutput> {
  if (!isCompanyAdmin(tenant)) {
    throw new ReportPermissionError(
      `Only a company admin can approve a sales report. Your role is "${tenant.role}"; ask an admin in your company to approve it.`,
    );
  }
  const parsed = ApproveReportInputSchema.safeParse({ runId: rawRunId });
  if (!parsed.success) {
    throw new ReportInputError(
      parsed.error.issues[0]?.message ?? "runId is required.",
    );
  }
  const record = await getReport(
    tenant.orgId,
    parsed.data.runId,
    options.connectionString,
  );
  if (!record) {
    throw new ReportNotFoundError(
      "No sales report with that run ID exists in this company.",
    );
  }
  if (record.status !== "awaiting_approval") {
    throw new ReportStateError(
      `Report ${record.runId} is "${record.status}", not awaiting approval, so there is nothing to approve. Check get_report_status.`,
    );
  }

  const send = options.sendEvent ?? sendReportEvent;
  try {
    await send({
      runId: record.runId,
      type: REPORT_APPROVAL_EVENT,
      payload: { approverId: tenant.userId },
    });
  } catch (error) {
    const detail = redactError(error);
    console.error(`Could not send approval for report ${record.runId}: ${detail}`);
    throw new ReportStateError(
      `Could not send the approval to report ${record.runId} (it may no longer be waiting). Check get_report_status and try again if it is still awaiting approval.`,
    );
  }

  return { runId: record.runId, approvalSent: true };
}

/** Short text form of a status result for the model and the user. */
function formatPkr(value: number | string): string {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) return String(value);
  return `PKR ${number.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatReportStatus(status: GetReportStatusOutput): string {
  const lines = [
    `Report ${status.runId} (${status.year}): ${status.status} - step ${status.currentStep}, ${status.pagesDone} page(s) read.`,
  ];
  if (status.months !== 12) {
    lines.push(`Period: ${status.months} months starting ${status.year}-01.`);
  }
  if (status.refusedReason) {
    lines.push(`Refused: ${status.refusedReason}`);
  }
  if (status.expiredReason) {
    lines.push(`Expired: ${status.expiredReason}`);
  }
  if (status.cancelledReason) {
    lines.push(`Cancelled: ${status.cancelledReason}`);
  }
  if (status.error) {
    lines.push(
      `Error: ${status.error}. Start a new run with start_sales_report if you still need the report.`,
    );
  }
  if (status.summary) {
    const { summary } = status;
    lines.push(
      `Summary: ${summary.ordersCounted} orders, revenue ${formatPkr(summary.totals.revenue)}, ${summary.totals.units} units.`,
    );
    if (summary.topProduct) {
      lines.push(
        `Top product: ${summary.topProduct.productName} (${summary.topProduct.units} units, revenue ${formatPkr(summary.topProduct.revenue)}).`,
      );
    }
    if (summary.topCustomer) {
      lines.push(
        `Top customer: ${summary.topCustomer.customerName} (${summary.topCustomer.orders} orders, revenue ${formatPkr(summary.topCustomer.revenue)}).`,
      );
    }
    lines.push(UNTRUSTED_DATA_NOTE);
  }
  return lines.join("\n");
}
