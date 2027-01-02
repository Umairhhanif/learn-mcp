import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  errorTypeOf,
  logToolCall,
  withSpan,
  type ToolCallResult,
} from "./observability";
import { redactError, redactSecrets } from "./redact";
import type { Tenant } from "./tenant";

// Tool-call audit log (prompt 6, risk R12).
//
// One row per tools/call that reached a tool handler: who (company and user
// from the verified token), which tool, when (epoch ms), how it ended and how
// long it took. Arguments and results are never stored here, and the text and
// structuredContent returned to the caller are scrubbed of secrets first.
//
// The table lives in the auth D1 database (migrations/0002_audit_log.sql) next
// to the identities it names. A failed audit write is logged (redacted) and
// never fails the tool call: losing an audit row must not take the server down.

export type AuditOutcome = ToolCallResult;

export type AuditEntry = {
  orgId: string;
  userId: string;
  tool: string;
  result: AuditOutcome;
  durationMs: number;
  at?: number;
};

const INSERT_SQL = `INSERT INTO audit_log
  (id, org_id, user_id, tool, result, duration_ms, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)`;

/** Write one row to the audit_log table. Never throws. */
export async function recordAudit(entry: AuditEntry): Promise<void> {
  try {
    await env.AUTH_DB.prepare(INSERT_SQL)
      .bind(
        crypto.randomUUID(),
        entry.orgId,
        entry.userId,
        entry.tool,
        entry.result,
        Math.max(0, Math.round(entry.durationMs)),
        entry.at ?? Date.now(),
      )
      .run();
  } catch (error) {
    console.error(
      `Audit log write failed for ${entry.tool}: ${redactError(error)}`,
    );
  }
}

// What the recorded result class means:
//   ok                    the handler returned a normal result (including a task handle)
//   error                 threw, or returned isError: true (validation, role, rate limit, DB)
//   input_required        paused with an elicitation form (requestState flow)
//   confirmation_required two-call fallback: waiting for the sealed token back
//   not_confirmed         the user declined the confirmation form
function auditOutcome(result: unknown): AuditOutcome {
  if (!result || typeof result !== "object") return "ok";
  const record = result as Record<string, unknown>;
  if (record.isError === true) return "error";
  if (record.resultType === "input_required") return "input_required";
  const structured = record.structuredContent as
    | Record<string, unknown>
    | undefined;
  if (structured?.status === "confirmation_required") {
    return "confirmation_required";
  }
  if (structured?.status === "not_confirmed") return "not_confirmed";
  return "ok";
}

// Scrub secrets from strings in structuredContent. Bounded depth so a deeply
// nested result cannot blow the stack.
function redactDeep(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (depth >= 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = redactDeep(item, depth + 1);
  }
  return out;
}

// Tool results are scrubbed on the way out: text blocks always, plus string
// values in structuredContent. InputRequiredResult's requestState and
// inputRequests are left untouched (requestState is signed state, not text).
function redactToolResult(result: unknown): unknown {
  if (!result || typeof result !== "object") return result;
  const record = result as Record<string, unknown>;
  let changed = false;

  let content = record.content;
  if (Array.isArray(content)) {
    content = content.map((item) => {
      if (!item || typeof item !== "object") return item;
      const block = item as Record<string, unknown>;
      if (block.type !== "text" || typeof block.text !== "string") return item;
      const text = redactSecrets(block.text);
      if (text === block.text) return item;
      changed = true;
      return { ...block, text };
    });
  }

  let structuredContent = record.structuredContent;
  if (structuredContent !== undefined) {
    const redacted = redactDeep(structuredContent);
    if (JSON.stringify(redacted) !== JSON.stringify(structuredContent)) {
      changed = true;
      structuredContent = redacted;
    }
  }

  if (!changed) return result;
  const out: Record<string, unknown> = { ...record };
  if (content !== undefined) out.content = content;
  if (structuredContent !== undefined) out.structuredContent = structuredContent;
  return out;
}

// A thrown error keeps its class and code (ProtocolError's code matters to the
// client); only its message is scrubbed in place when it carries a secret.
function redactThrown(error: unknown): unknown {
  if (error instanceof Error) {
    const message = redactSecrets(error.message);
    if (message !== error.message) error.message = message;
    return error;
  }
  return typeof error === "string" ? redactSecrets(error) : error;
}

type ToolCallback = (...args: unknown[]) => unknown;
type RegisterToolFn = (
  name: string,
  config: unknown,
  cb: ToolCallback,
) => unknown;

/**
 * Wrap `server.registerTool` so every tool call is audited and its result
 * scrubbed of secrets. Call this right after constructing the McpServer and
 * before registering any tool. Covers plain tools and app tools alike, because
 * registerAppTool calls McpServer.registerTool.
 */
export function attachAudit(
  server: McpServer,
  tenant: Pick<Tenant, "orgId" | "userId">,
): void {
  const target = server as unknown as { registerTool: RegisterToolFn };
  const original = target.registerTool.bind(server);

  target.registerTool = (name, config, cb) => {
    const wrapped: ToolCallback = (...args) =>
      withSpan(
        `mcp.tool ${name}`,
        { "mcp.tool.name": name, "org.id": tenant.orgId },
        async () => {
          const started = Date.now();
          try {
            const result = await cb(...args);
            const outcome = auditOutcome(result);
            const durationMs = Date.now() - started;
            const errorType =
              outcome === "error" ? "tool_error" : undefined;
            await recordAudit({
              orgId: tenant.orgId,
              userId: tenant.userId,
              tool: name,
              result: outcome,
              durationMs,
            });
            logToolCall({
              tool: name,
              orgId: tenant.orgId,
              userId: tenant.userId,
              result: outcome,
              durationMs,
              errorType,
            });
            return redactToolResult(result);
          } catch (error) {
            const durationMs = Date.now() - started;
            const errorType = errorTypeOf(error);
            await recordAudit({
              orgId: tenant.orgId,
              userId: tenant.userId,
              tool: name,
              result: "error",
              durationMs,
            });
            logToolCall({
              tool: name,
              orgId: tenant.orgId,
              userId: tenant.userId,
              result: "error",
              durationMs,
              errorType,
            });
            throw redactThrown(error);
          }
        },
      );
    return original(name, config, wrapped);
  };
}
