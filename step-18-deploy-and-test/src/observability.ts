import { tracing } from "cloudflare:workers";

// Prompt 5: structured logging and custom trace spans.
//
// One tool call writes one JSON log line with only routing and timing fields:
// tool name, company ID, user ID, duration, result and (on failure) an error
// type. Tool arguments and results are never logged: they can hold personal
// data, and tool results can echo row values. Error messages are reduced to
// their class/code for the same reason.

export type ToolCallResult =
  | "ok"
  | "error"
  | "input_required"
  | "confirmation_required"
  | "not_confirmed";

export type ToolCallLogEntry = {
  tool: string;
  orgId: string;
  userId: string;
  durationMs: number;
  result: ToolCallResult;
  errorType?: string;
};

const ZERO_TRACE_ID = "00000000000000000000000000000000";

/** Classify an error without its message, which may echo row values. */
export function errorTypeOf(error: unknown): string {
  if (error instanceof Error) {
    const name = error.name || "Error";
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" || typeof code === "number"
      ? `${name}:${code}`
      : name;
  }
  return typeof error;
}

/** Write one tool call as a single structured JSON log line. Never throws. */
export function logToolCall(entry: ToolCallLogEntry): void {
  const traceId = tracing.getActiveSpan()?.spanContext().traceId;
  const line = {
    event: "tool_call",
    tool: entry.tool,
    orgId: entry.orgId,
    userId: entry.userId,
    durationMs: Math.max(0, Math.round(entry.durationMs)),
    result: entry.result,
    errorType: entry.errorType,
    at: new Date().toISOString(),
    traceId: traceId && traceId !== ZERO_TRACE_ID ? traceId : undefined,
  };
  const text = JSON.stringify(line);
  // Errors go to console.error so the Workers Logs error views pick them up.
  if (entry.result === "error") {
    console.error(text);
  } else {
    console.log(text);
  }
}

// Run work inside a custom span, record whether it succeeded or failed, and
// let the error propagate. Spans nest under whichever span is active, so a
// tool span contains its database, queue and workflow child spans.
export async function withSpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      const value = await run();
      span.setStatus({ code: "ok" });
      return value;
    } catch (error) {
      span.recordException(error instanceof Error ? error : String(error));
      span.setStatus({ code: "error", message: errorTypeOf(error) });
      throw error;
    }
  });
}
