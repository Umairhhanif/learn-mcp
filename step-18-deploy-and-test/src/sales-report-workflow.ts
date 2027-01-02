import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import { withSpan } from "./observability";
import { redactError } from "./redact";
import {
  cancelReport,
  ensureReport,
  expireReport,
  failReport,
  finalizeSalesReport,
  getReport,
  markReportRunning,
  ORDERS_PER_PAGE,
  publishReport,
  recordOrderPage,
  refuseReport,
  requestReportConfirmation,
  resumeReportConfirmation,
  setReportProgress,
  type OrderCursor,
  type OrderPageResult,
} from "./db/reports";
import { resolveTenant } from "./tenant";

// The Workflow's identity in cloudflare.config.ts. The step number is in the
// name because Workflow names are unique across the whole account, and a
// later step copying this Worker must not take over this step's runs.
export const SALES_REPORT_WORKFLOW_NAME =
  "learn-mcp-step-18-sales-report";
export const SALES_REPORT_WORKFLOW_EXPORT = "GenerateSalesReportWorkflow";

// A short durable pause before the snapshot: a bulk import started just before
// the report may still have rows in the step 12 queue, and the report should
// count those orders rather than miss them. Waiting uses no CPU.
export const IMPORT_SETTLE_SLEEP = "30 seconds";

// The roles Better Auth's organization plugin gives company members. Any
// member may start work in their company; admin-only actions check separately.
export const REPORT_ROLES = new Set(["owner", "admin", "member"]);
// Matches isCompanyAdmin in src/tenant.ts: only owner and admin may approve.
export const REPORT_ADMIN_ROLES = new Set(["owner", "admin"]);

// The approval event the approve_report tool sends to a waiting run, and how
// long a run waits before it expires. The timeout is inside Cloudflare's
// 1 second to 365 day range.
export const REPORT_APPROVAL_EVENT = "report_approval";
export const REPORT_APPROVAL_TIMEOUT = "3 days";
export const ApprovalEventSchema = z
  .object({
    approverId: z.string().min(1).max(128),
  })
  .strict();
export type ReportApprovalPayload = z.infer<typeof ApprovalEventSchema>;

// A report longer than one calendar year waits here for the user's
// confirmation, sent by tasks/update as this event.
export const REPORT_CONFIRMATION_EVENT = "report_confirmation";
export const REPORT_CONFIRMATION_TIMEOUT = "3 days";
export const REPORT_CONFIRMATION_THRESHOLD_MONTHS = 12;
export const ConfirmationEventSchema = z
  .object({
    userId: z.string().min(1).max(128),
    accepted: z.boolean(),
  })
  .strict();
export type ReportConfirmationPayload = z.infer<
  typeof ConfirmationEventSchema
>;

// Saved in the run's params when the tool starts the Workflow. The company and
// user come from the verified token, never from tool or Workflow input.
export const SalesReportParamsSchema = z
  .object({
    tenant: z
      .object({
        orgId: z.string().min(1).max(128),
        userId: z.string().min(1).max(128),
        requestId: z.string().min(1).max(128),
      })
      .strict(),
    runId: z.string().min(1).max(100),
    year: z.number().int().min(2000).max(2100),
    months: z.number().int().min(1).max(24).default(12),
  })
  .strict();
export type SalesReportParams = z.infer<typeof SalesReportParamsSchema>;

export type SalesReportOutcome =
  | { runId: string; status: "published"; approvedBy: string }
  | { runId: string; status: "refused"; reason: string }
  | { runId: string; status: "expired"; reason: string }
  | { runId: string; status: "cancelled"; reason: string };

type StarterCheck =
  | { allowed: true }
  | { allowed: false; reason: string };

export type SalesReportStepDeps = {
  /** Tests point this at a scratch database; production uses Hyperdrive. */
  connectionString?: string;
  /** Tests can simulate a membership change; production reads D1. */
  resolveUser?: (
    orgId: string,
    userId: string,
  ) => Promise<{ role: string } | null>;
  /** Tests can shrink the page size so a handful of orders spans several pages. */
  orderPageSize?: number;
};

/**
 * The named, retry-safe steps of generate_sales_report. Kept separate from the
 * WorkflowEntrypoint class so tests can run the same steps with a fake step
 * that caches results the way Workflows does.
 */
export async function executeSalesReport(
  rawParams: unknown,
  step: WorkflowStep,
  deps: SalesReportStepDeps = {},
): Promise<SalesReportOutcome> {
  const parsed = SalesReportParamsSchema.safeParse(rawParams);
  if (!parsed.success) {
    // Retrying bad params can never succeed. Fail the instance at once
    // instead of burning retries.
    throw new NonRetryableError(
      "Sales report Workflow received invalid params.",
    );
  }
  const { tenant, runId, year, months } = parsed.data;
  const { orgId, userId, requestId } = tenant;
  const connectionString = deps.connectionString;
  const resolveUser = deps.resolveUser ?? resolveTenant;
  const pageSize = deps.orderPageSize ?? ORDERS_PER_PAGE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new NonRetryableError("Sales report page size must be positive.");
  }

  // The step currently running, so a failure records where the run stopped.
  let activeStep = "prepare-report";

  try {
    // Step results are saved by name and replayed on resume, so every step
    // below is safe to run again: writes are keyed by (org, run, page) or the
    // run row itself.
    await step.do("prepare-report", async () => {
      await ensureReport(
        { orgId, runId, userId, requestId, year, months },
        connectionString,
      );
      await setReportProgress(orgId, runId, "prepared", connectionString);
      return { ready: true };
    });

    // Background work can start long after the request. Check current
    // membership in D1 before reading any business data, and stop the run
    // cleanly if the starter has left the company.
    activeStep = "check-starter";
    const starter = await step.do(
      "check-starter",
      async (): Promise<StarterCheck> => {
        const current = await resolveUser(orgId, userId);
        if (!current || !REPORT_ROLES.has(current.role)) {
          const reason = !current
            ? "The user who started the report is no longer a member of this company."
            : "The user's current role may not generate a sales report.";
          await refuseReport(orgId, runId, reason, connectionString);
          return { allowed: false, reason };
        }
        await markReportRunning(orgId, runId, "settling-imports", connectionString);
        return { allowed: true };
      },
    );
    if (!starter.allowed) {
      return { runId, status: "refused", reason: starter.reason };
    }

    // A report longer than one calendar year is larger than usual: pause in
    // input_required until the user confirms through tasks/update. The wait
    // uses no CPU and survives redeploys; the answer is re-checked for the
    // right starter and current membership before any order is read.
    if (months > REPORT_CONFIRMATION_THRESHOLD_MONTHS) {
      activeStep = "request-confirmation";
      await step.do("request-confirmation", async () => {
        const requested = await requestReportConfirmation(
          orgId,
          runId,
          connectionString,
        );
        if (!requested) {
          throw new NonRetryableError(
            "This report is no longer waiting for confirmation.",
          );
        }
        return { requested: true };
      });

      activeStep = "await-confirmation";
      let confirmationPayload: unknown;
      try {
        const confirmationEvent =
          await step.waitForEvent<ReportConfirmationPayload>(
            "await-confirmation",
            {
              type: REPORT_CONFIRMATION_EVENT,
              timeout: REPORT_CONFIRMATION_TIMEOUT,
            },
          );
        confirmationPayload = confirmationEvent.payload;
      } catch {
        const reason = `No confirmation arrived within ${REPORT_CONFIRMATION_TIMEOUT} for the ${months}-month report; the task was cancelled.`;
        activeStep = "cancel-report";
        await step.do("cancel-report", async () => {
          await cancelReport(orgId, runId, reason, connectionString);
          return { cancelled: true };
        });
        return { runId, status: "cancelled", reason };
      }

      activeStep = "check-confirmation";
      const confirmation = await step.do(
        "check-confirmation",
        async (): Promise<StarterCheck> => {
          const parsedEvent = ConfirmationEventSchema.safeParse(
            confirmationPayload,
          );
          let reason: string | null = null;
          if (!parsedEvent.success) {
            reason =
              "The confirmation event did not name the user, so the task was cancelled.";
          } else if (parsedEvent.data.userId !== userId) {
            reason =
              "The confirmation did not come from the user who started the task, so the task was cancelled.";
          } else if (!parsedEvent.data.accepted) {
            reason = `The ${months}-month report was not confirmed, so the task was cancelled.`;
          } else {
            const current = await resolveUser(orgId, userId);
            if (!current || !REPORT_ROLES.has(current.role)) {
              reason = !current
                ? "The user who started the report is no longer a member of this company, so the task was cancelled."
                : "The user's current role may not generate a sales report, so the task was cancelled.";
            }
          }
          if (reason) {
            await cancelReport(orgId, runId, reason, connectionString);
            return { allowed: false, reason };
          }
          const resumed = await resumeReportConfirmation(
            orgId,
            runId,
            "confirmed",
            connectionString,
          );
          if (!resumed) {
            const row = await getReport(orgId, runId, connectionString);
            return {
              allowed: false,
              reason:
                row?.cancelledReason ??
                "The report task is no longer waiting for confirmation, so it was cancelled.",
            };
          }
          return { allowed: true };
        },
      );
      if (!confirmation.allowed) {
        return { runId, status: "cancelled", reason: confirmation.reason };
      }
    }

    activeStep = "settle-imports";
    await step.sleep("settle-imports", IMPORT_SETTLE_SLEEP);

    // The wait above can be long (a 30-second sleep, and up to 3 days for a
    // long report's confirmation), so re-check the starter's current
    // membership and role again right before reading any order rows.
    activeStep = "recheck-starter";
    const recheck = await step.do(
      "recheck-starter",
      async (): Promise<StarterCheck> => {
        const current = await resolveUser(orgId, userId);
        if (!current || !REPORT_ROLES.has(current.role)) {
          const reason = !current
            ? "The user who started the report is no longer a member of this company."
            : "The user's current role may not generate a sales report.";
          await refuseReport(orgId, runId, reason, connectionString);
          return { allowed: false, reason };
        }
        return { allowed: true };
      },
    );
    if (!recheck.allowed) {
      return { runId, status: "refused", reason: recheck.reason };
    }

    // Page through the year in a stable keyset order. Each page is its own
    // named step: its summary is saved to report_parts and the step returns
    // only a small cursor, so step results stay far below the 1 MiB limit.
    let cursor: OrderCursor | null = null;
    let page = 0;
    for (;;) {
      const pageNumber = page;
      const pageCursor: OrderCursor | null = cursor;
      activeStep = `load-orders-page-${pageNumber}`;
      const result: OrderPageResult = await step.do(
        `load-orders-page-${pageNumber}`,
        async (): Promise<OrderPageResult> =>
          recordOrderPage(
            {
              orgId,
              runId,
              year,
              page: pageNumber,
              cursor: pageCursor,
              limit: pageSize,
              months,
            },
            connectionString,
          ),
      );
      if (!result.hasMore || !result.nextCursor) break;
      cursor = result.nextCursor;
      page = pageNumber + 1;
    }

    activeStep = "compute-report";
    await step.do("compute-report", async () => {
      await setReportProgress(orgId, runId, "computing-report", connectionString);
      return finalizeSalesReport(
        orgId,
        runId,
        year,
        connectionString,
        months,
      );
    });

    // Wait for a company admin's approval. While waiting the instance is
    // paused (no CPU runs, and it survives redeploys) until approve_report
    // sends report_approval or the 3-day timeout passes. The platform does not
    // document a timeout error class, so any rejection from the wait is
    // treated as no approval: the run expires and nothing is published.
    activeStep = "await-approval";
    let approvalPayload: unknown;
    try {
      const approvalEvent =
        await step.waitForEvent<ReportApprovalPayload>("await-approval", {
          type: REPORT_APPROVAL_EVENT,
          timeout: REPORT_APPROVAL_TIMEOUT,
        });
      approvalPayload = approvalEvent.payload;
    } catch {
      const reason = `No approval arrived within ${REPORT_APPROVAL_TIMEOUT}; the report expired and was not published.`;
      activeStep = "expire-report";
      await step.do("expire-report", async () => {
        await expireReport(orgId, runId, reason, connectionString);
        return { expired: true };
      });
      return { runId, status: "expired", reason };
    }

    // Right before publishing, re-check the approver's and starter's current
    // membership and roles in D1. A demotion or removal after the approval was
    // sent stops the publish and ends the run as refused.
    activeStep = "publish-report";
    return await step.do(
      "publish-report",
      async (): Promise<SalesReportOutcome> => {
        const approval = ApprovalEventSchema.safeParse(approvalPayload);
        if (!approval.success) {
          const reason =
            "The approval event did not name an approver, so the report was not published.";
          await refuseReport(orgId, runId, reason, connectionString);
          return { runId, status: "refused", reason };
        }
        const { approverId } = approval.data;
        await setReportProgress(
          orgId,
          runId,
          "publishing-report",
          connectionString,
        );

        const approver = await resolveUser(orgId, approverId);
        if (!approver) {
          const reason =
            "The approver is no longer a member of this company, so the report was not published.";
          await refuseReport(orgId, runId, reason, connectionString);
          return { runId, status: "refused", reason };
        }
        if (!REPORT_ADMIN_ROLES.has(approver.role)) {
          const reason =
            "The approver is no longer a company admin, so the report was not published.";
          await refuseReport(orgId, runId, reason, connectionString);
          return { runId, status: "refused", reason };
        }

        const starter = await resolveUser(orgId, userId);
        if (!starter || !REPORT_ROLES.has(starter.role)) {
          const reason =
            "The user who started the report is no longer a member of this company, so the report was not published.";
          await refuseReport(orgId, runId, reason, connectionString);
          return { runId, status: "refused", reason };
        }

        const published = await publishReport(
          orgId,
          runId,
          approverId,
          connectionString,
        );
        if (published) {
          return { runId, status: "published", approvedBy: approverId };
        }

        // A retried publish step can find the run already published. Never
        // publish twice: report what the row already says.
        const row = await getReport(orgId, runId, connectionString);
        if (row?.status === "published") {
          return {
            runId,
            status: "published",
            approvedBy: row.approvedBy ?? approverId,
          };
        }
        if (row?.status === "cancelled") {
          return {
            runId,
            status: "cancelled",
            reason: row.cancelledReason ?? "The report task was cancelled.",
          };
        }
        const reason =
          row?.refusedReason ??
          row?.expiredReason ??
          "The report run is no longer awaiting approval, so it was not published.";
        return row?.status === "expired"
          ? { runId, status: "expired", reason }
          : { runId, status: "refused", reason };
      },
    );
  } catch (error) {
    // A step that ran out of retries ends the run. Record a short error on the
    // report row (best effort) and rethrow so the instance shows as errored.
    // Stored on the report row and later shown via get_report_status, so it
    // must never carry a connection string or token from the step error.
    const message = redactError(error);
    await step
      .do("mark-failed", async () => {
        await failReport(
          orgId,
          runId,
          message,
          activeStep,
          connectionString,
        );
        return { marked: true };
      })
      .catch(() => undefined);
    throw error;
  }
}

// The Workflow class exported by src/index.ts and declared with
// exports.workflow in cloudflare.config.ts. Cloudflare runs run() from the
// start of the function after a crash, but each named step whose result was
// saved is skipped and its saved result is reused.
export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  SalesReportParams
> {
  async run(
    event: Readonly<WorkflowEvent<SalesReportParams>>,
    step: WorkflowStep,
  ): Promise<SalesReportOutcome> {
    return withSpan(
      "workflow.run sales-report",
      { "workflow.name": "sales-report" },
      () => executeSalesReport(event.payload, step),
    );
  }
}
