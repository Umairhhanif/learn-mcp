import {
  CLIENT_CAPABILITIES_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  cancelReport,
  getReportForUser,
  resumeReportConfirmation,
  type ReportRecord,
} from "./db/reports";
import {
  REPORT_CONFIRMATION_EVENT,
  REPORT_ROLES,
} from "./sales-report-workflow";
import {
  formatReportStatus,
  reportStatusFromRecord,
  sendReportEvent,
  startSalesReport,
  terminateReportInstance,
  type GetSalesReportStatusDeps,
  type ReportEventSender,
  type SalesReportRequestInput,
  type StartSalesReportDeps,
} from "./sales-reports";
import { redactError } from "./redact";
import { resolveTenant, type Tenant } from "./tenant";
import { enforceWriteRateLimit } from "./user-state";

// Tasks extension (protocol revision 2026-07-28). The SDK has no Tasks runtime
// yet, so the extension is advertised in capabilities and its methods are
// registered as custom request handlers.
export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const TASK_POLL_INTERVAL_MS = 5_000;
// One key per outstanding server-to-client request, unique over the task's
// lifetime. A report asks at most once, so one fixed key is enough.
export const CONFIRMATION_REQUEST_KEY = "confirm-report-size";

const TaskIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe("The task ID returned by generate_sales_report");
const GetTaskParamsSchema = z.object({ taskId: TaskIdSchema }).strict();
const CancelTaskParamsSchema = z
  .object({
    taskId: TaskIdSchema.describe("The task ID to cancel"),
  })
  .strict();
// The SDK lifts the wire-only inputResponses field off tasks/update params
// onto ctx.mcpReq.inputResponses before calling the handler, so params only
// carry taskId here.
const UpdateTaskParamsSchema = z
  .object({
    taskId: TaskIdSchema.describe("The task ID to update"),
  })
  .strict();

// An ElicitResult for this server's confirmation form. Unknown keys such as
// _meta are allowed; only action and content.confirm matter.
const ConfirmationResponseSchema = z
  .object({
    action: z.enum(["accept", "decline", "cancel"]),
    content: z
      .object({ confirm: z.boolean().optional() })
      .loose()
      .optional(),
  })
  .loose();

export type CreateSalesReportTask = {
  resultType: "task";
  taskId: string;
  status: "working";
  statusMessage: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs: number;
};

export type SalesReportTaskResult = {
  resultType: "complete";
  taskId: string;
  status: "working" | "input_required" | "completed" | "failed" | "cancelled";
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  inputRequests?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

// The client declares Tasks in its per-request 2026-07-28 _meta envelope.
// The SDK's RequestMetaEnvelope type is still empty, so narrow the cast here.
export function clientSupportsTasks(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] as
    | { extensions?: Record<string, unknown> }
    | undefined;
  return Boolean(capabilities?.extensions?.[TASKS_EXTENSION_ID]);
}

function missingTasksCapability(): ProtocolError {
  return new ProtocolError(
    ProtocolErrorCode.MissingRequiredClientCapability,
    "Missing required client capability",
    { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } },
  );
}

function taskNotFound(): ProtocolError {
  return new ProtocolError(
    ProtocolErrorCode.InvalidParams,
    "Failed to retrieve task: Task not found",
  );
}

function confirmationRequest(record: ReportRecord): Record<string, unknown> {
  const start = `${record.year}-01-01`;
  const end = new Date(Date.UTC(record.year, record.months, 0))
    .toISOString()
    .slice(0, 10);
  const period = `${record.months} months of orders (${start} to ${end})`;
  return {
    [CONFIRMATION_REQUEST_KEY]: {
      method: "elicitation/create",
      params: {
        mode: "form",
        message: `This report would cover more than a year: ${period}. Confirm to continue, or decline to cancel the task.`,
        requestedSchema: {
          type: "object",
          properties: {
            confirm: {
              type: "boolean",
              title: `Generate the ${record.months}-month report`,
              description: `Confirm that you want ${period}.`,
              default: false,
            },
          },
          required: ["confirm"],
        },
      },
    },
  };
}

/**
 * Start the same Workflow as start_sales_report, but return a Tasks handle
 * straight away. The row is saved and the instance started before the handle
 * is returned, so tasks/get resolves immediately for any Worker copy.
 */
export async function startSalesReportTask(
  tenant: Tenant,
  input: SalesReportRequestInput,
  options: StartSalesReportDeps = {},
): Promise<CreateSalesReportTask> {
  const started = await startSalesReport(tenant, input, options);
  const record = await getReportForUser(
    { orgId: tenant.orgId, userId: tenant.userId },
    started.runId,
    options.connectionString,
  );
  if (!record) {
    throw new Error("The report row was not saved before returning the task.");
  }
  return {
    resultType: "task",
    taskId: started.runId,
    status: "working",
    statusMessage: `Report ${started.runId} (${started.year}) is queued for processing.`,
    createdAt: record.createdAt,
    lastUpdatedAt: record.updatedAt,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };
}

export type GetSalesReportTaskDeps = {
  connectionString?: string;
  getInstanceStatus?: GetSalesReportStatusDeps["getInstanceStatus"];
};

/**
 * Durable task state for one report: the caller's own reports row plus the
 * Workflow instance status, mapped to the Tasks lifecycle. Unknown task IDs,
 * other companies' tasks and other users' tasks all get the same not-found
 * error.
 */
export async function getSalesReportTask(
  tenant: Pick<Tenant, "orgId" | "userId">,
  rawTaskId: string,
  options: GetSalesReportTaskDeps = {},
): Promise<SalesReportTaskResult> {
  const parsed = GetTaskParamsSchema.safeParse({ taskId: rawTaskId });
  if (!parsed.success) throw taskNotFound();
  const record = await getReportForUser(
    { orgId: tenant.orgId, userId: tenant.userId },
    parsed.data.taskId,
    options.connectionString,
  );
  if (!record) throw taskNotFound();

  const status = await reportStatusFromRecord(record, options);
  const base = {
    resultType: "complete" as const,
    taskId: record.runId,
    createdAt: record.createdAt,
    lastUpdatedAt: record.updatedAt,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };

  if (status.status === "published") {
    return {
      ...base,
      status: "completed",
      statusMessage: `Report ${record.runId} (${record.year}) is published.`,
      result: {
        content: [{ type: "text", text: formatReportStatus(status) }],
        structuredContent: {
          runId: record.runId,
          year: record.year,
          months: record.months,
          status: "published",
          report: record.report,
        },
      },
    };
  }
  if (
    status.status === "failed" ||
    status.status === "refused" ||
    status.status === "expired"
  ) {
    const reason =
      status.error ??
      status.refusedReason ??
      status.expiredReason ??
      `The report workflow ended as "${status.status}".`;
    return {
      ...base,
      status: "failed",
      statusMessage: reason,
      error: { code: ProtocolErrorCode.InternalError, message: reason },
    };
  }
  if (status.status === "cancelled") {
    return {
      ...base,
      status: "cancelled",
      statusMessage:
        status.cancelledReason ?? "The report task was cancelled.",
    };
  }
  if (status.status === "input_required") {
    const start = `${record.year}-01-01`;
    const end = new Date(Date.UTC(record.year, record.months, 0))
      .toISOString()
      .slice(0, 10);
    return {
      ...base,
      status: "input_required",
      statusMessage: `Report ${record.runId} covers ${record.months} months (${start} to ${end}), more than a year; waiting for your confirmation.`,
      inputRequests: confirmationRequest(record),
    };
  }

  const statusMessage =
    status.status === "awaiting_approval"
      ? `Report computed and waiting for an admin to approve it with approve_report (${status.pagesDone} page(s) read).`
      : `Report ${record.year}: ${status.status} at step ${status.currentStep}, ${status.pagesDone} page(s) read.`;
  return { ...base, status: "working", statusMessage };
}

export type CancelSalesReportTaskDeps = {
  connectionString?: string;
  resolveUser?: (
    orgId: string,
    userId: string,
  ) => Promise<{ role: string } | null>;
  terminateInstance?: (runId: string) => Promise<void>;
};

export type TaskAck = { resultType: "complete" };

/**
 * Cancel a report task in the caller's company. The report row is marked
 * cancelled first, so a racing publish step can never publish it, and then the
 * Workflow instance is terminated. Finished tasks are acknowledged unchanged.
 */
export async function cancelSalesReportTask(
  tenant: Pick<Tenant, "orgId" | "userId">,
  rawTaskId: string,
  options: CancelSalesReportTaskDeps = {},
): Promise<TaskAck> {
  const parsed = GetTaskParamsSchema.safeParse({ taskId: rawTaskId });
  if (!parsed.success) throw taskNotFound();
  const record = await getReportForUser(
    { orgId: tenant.orgId, userId: tenant.userId },
    parsed.data.taskId,
    options.connectionString,
  );
  if (!record) throw taskNotFound();
  if (
    record.status === "published" ||
    record.status === "refused" ||
    record.status === "expired" ||
    record.status === "failed" ||
    record.status === "cancelled"
  ) {
    return { resultType: "complete" };
  }
  // Re-check the caller's current membership and role right before this
  // write. A removed or demoted user cannot continue the report either; the
  // task is still cancelled so nothing is left running for them.
  const resolveUser = options.resolveUser ?? resolveTenant;
  const current = await resolveUser(tenant.orgId, tenant.userId);
  const reason = !current
    ? "The user who started the report is no longer a member of this company, so the task was cancelled."
    : !REPORT_ROLES.has(current.role)
      ? "The user's current role may not generate a sales report, so the task was cancelled."
      : "The user cancelled the task with tasks/cancel.";
  const cancelled = await cancelReport(
    tenant.orgId,
    record.runId,
    reason,
    options.connectionString,
  );
  if (!cancelled) return { resultType: "complete" };

  const terminate = options.terminateInstance ?? terminateReportInstance;
  try {
    await terminate(record.runId);
  } catch (error) {
    // The row is already cancelled, so even if the instance already ended
    // nothing can publish; report the failure for logs only.
    const detail = redactError(error);
    console.error(`Could not terminate cancelled report ${record.runId}: ${detail}`);
  }
  return { resultType: "complete" };
}

export type UpdateSalesReportTaskDeps = {
  connectionString?: string;
  resolveUser?: (
    orgId: string,
    userId: string,
  ) => Promise<{ role: string } | null>;
  sendEvent?: ReportEventSender;
  terminateInstance?: (runId: string) => Promise<void>;
};

/**
 * Apply the client's answers to the task's outstanding inputRequests. The task
 * row is found inside the caller's company and user, so another company's or
 * another user's answer can never reach it. The starter's current membership
 * is re-checked before continuing: a removed user's waiting task is cancelled
 * with a clear reason. Unknown or already-answered keys are ignored.
 */
export async function updateSalesReportTask(
  tenant: Pick<Tenant, "orgId" | "userId">,
  rawTaskId: string,
  rawInputResponses: Record<string, unknown>,
  options: UpdateSalesReportTaskDeps = {},
): Promise<TaskAck> {
  const parsedId = GetTaskParamsSchema.safeParse({ taskId: rawTaskId });
  if (!parsedId.success) throw taskNotFound();
  const parsedResponses = z
    .record(z.string(), z.unknown())
    .safeParse(rawInputResponses);
  if (!parsedResponses.success) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Failed to update task: inputResponses must be an object",
    );
  }
  const record = await getReportForUser(
    { orgId: tenant.orgId, userId: tenant.userId },
    parsedId.data.taskId,
    options.connectionString,
  );
  if (!record) throw taskNotFound();
  if (record.status !== "input_required") {
    // Already answered, resumed, cancelled or finished: ignore late answers.
    return { resultType: "complete" };
  }

  const resolveUser = options.resolveUser ?? resolveTenant;
  const current = await resolveUser(tenant.orgId, tenant.userId);
  if (!current || !REPORT_ROLES.has(current.role)) {
    const reason = !current
      ? "The user who started the report is no longer a member of this company, so the task was cancelled."
      : "The user's current role may not generate a sales report, so the task was cancelled.";
    await cancelReport(
      tenant.orgId,
      record.runId,
      reason,
      options.connectionString,
    );
    const terminate = options.terminateInstance ?? terminateReportInstance;
    try {
      await terminate(record.runId);
    } catch (error) {
      const detail = redactError(error);
      console.error(`Could not terminate cancelled report ${record.runId}: ${detail}`);
    }
    return { resultType: "complete" };
  }

  const rawAnswer = parsedResponses.data[CONFIRMATION_REQUEST_KEY];
  if (rawAnswer === undefined) {
    // Unknown or already-satisfied key: ignore per the Tasks spec.
    return { resultType: "complete" };
  }
  const answer = ConfirmationResponseSchema.safeParse(rawAnswer);
  if (!answer.success) {
    // Malformed response: leave the request outstanding so the client can fix it.
    return { resultType: "complete" };
  }

  const accepted =
    answer.data.action === "accept" && answer.data.content?.confirm === true;
  if (!accepted) {
    const reason =
      answer.data.action === "accept"
        ? `The ${record.months}-month report was not confirmed, so the task was cancelled.`
        : `The user declined the ${record.months}-month report confirmation, so the task was cancelled.`;
    await cancelReport(
      tenant.orgId,
      record.runId,
      reason,
      options.connectionString,
    );
    const terminate = options.terminateInstance ?? terminateReportInstance;
    try {
      await terminate(record.runId);
    } catch (error) {
      const detail = redactError(error);
      console.error(`Could not terminate cancelled report ${record.runId}: ${detail}`);
    }
    return { resultType: "complete" };
  }

  // Move the row back to running first so a duplicate tasks/update cannot
  // send the confirmation event twice.
  const resumed = await resumeReportConfirmation(
    tenant.orgId,
    record.runId,
    "confirmation received",
    options.connectionString,
  );
  if (!resumed) return { resultType: "complete" };

  const send = options.sendEvent ?? sendReportEvent;
  try {
    await send({
      runId: record.runId,
      type: REPORT_CONFIRMATION_EVENT,
      payload: { userId: tenant.userId, accepted: true },
    });
  } catch (error) {
    const detail = redactError(error);
    const reason = `Could not deliver the confirmation to the report workflow: ${detail}`.slice(
      0,
      1000,
    );
    await cancelReport(
      tenant.orgId,
      record.runId,
      reason,
      options.connectionString,
    ).catch(() => undefined);
    console.error(`Could not send confirmation for report ${record.runId}: ${detail}`);
    throw new ProtocolError(ProtocolErrorCode.InternalError, reason);
  }
  return { resultType: "complete" };
}

/** Advertise Tasks and register tasks/get, tasks/update and tasks/cancel for this request's tenant. */
export function attachTasks(
  server: McpServer,
  tenant: Pick<Tenant, "orgId" | "userId">,
): void {
  const low = server.server;
  low.registerCapabilities({
    extensions: { [TASKS_EXTENSION_ID]: {} },
  });
  low.setRequestHandler(
    "tasks/get",
    { params: GetTaskParamsSchema },
    async (params, ctx) => {
      if (!clientSupportsTasks(ctx)) throw missingTasksCapability();
      return getSalesReportTask(tenant, params.taskId);
    },
  );
  low.setRequestHandler(
    "tasks/update",
    { params: UpdateTaskParamsSchema },
    async (params, ctx) => {
      if (!clientSupportsTasks(ctx)) throw missingTasksCapability();
      await enforceWriteRateLimit(tenant);
      const inputResponses = ctx.mcpReq.inputResponses ?? {};
      return updateSalesReportTask(tenant, params.taskId, inputResponses);
    },
  );
  low.setRequestHandler(
    "tasks/cancel",
    { params: CancelTaskParamsSchema },
    async (params, ctx) => {
      if (!clientSupportsTasks(ctx)) throw missingTasksCapability();
      await enforceWriteRateLimit(tenant);
      return cancelSalesReportTask(tenant, params.taskId);
    },
  );
}
