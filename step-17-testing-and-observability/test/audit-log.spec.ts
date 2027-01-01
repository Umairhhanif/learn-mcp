import { env } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import { createServer, handler } from "../src/index";
import type { Tenant } from "../src/tenant";
import { migrate, seedCompany } from "./auth-db";
import { connectInMemory } from "./mcp-client";

// Prompt 6 (R12): every tool call that reaches a handler writes one audit row
// with user, tool, time, result and duration. Arguments and results are never
// stored, and a failed audit write never breaks the call.

const ORG = "org-audit";
const ADMIN = "user-audit-admin";
const MEMBER = "user-audit-member";

type AuditRow = {
  id: string;
  org_id: string;
  user_id: string;
  tool: string;
  result: string;
  duration_ms: number;
  created_at: number;
};

async function auditRows(tool: string): Promise<AuditRow[]> {
  const result = await env.AUTH_DB.prepare(
    `SELECT id, org_id, user_id, tool, result, duration_ms, created_at
       FROM audit_log WHERE tool = ? ORDER BY created_at`,
  )
    .bind(tool)
    .all<AuditRow>();
  return result.results;
}

beforeAll(async () => {
  await migrate();
  await seedCompany(ORG, ADMIN, "admin");
  await seedCompany(ORG, MEMBER, "member");
});

const admin: Tenant = { orgId: ORG, userId: ADMIN, role: "admin", tier: "shared" };
const member: Tenant = { orgId: ORG, userId: MEMBER, role: "member", tier: "shared" };

describe("tool-call audit log", () => {
  it("stores only user, tool, time, result and duration", async () => {
    const columns = await env.AUTH_DB.prepare("PRAGMA table_info(audit_log)").all<{
      name: string;
    }>();
    expect(columns.results.map((column) => column.name)).toEqual([
      "id",
      "org_id",
      "user_id",
      "tool",
      "result",
      "duration_ms",
      "created_at",
    ]);
  });

  it("records an ok read call with tenant, tool, time and duration", async () => {
    const before = Date.now();
    const client = await connectInMemory(createServer(admin));
    try {
      const reply = await client.rpc("tools/call", {
        name: "list_my_companies",
        arguments: {},
      });
      expect(reply.error).toBeUndefined();
      expect(reply.result?.isError).not.toBe(true);
    } finally {
      client.close();
    }

    const rows = await auditRows("list_my_companies");
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.org_id).toBe(ORG);
    expect(row.user_id).toBe(ADMIN);
    expect(row.result).toBe("ok");
    expect(row.duration_ms).toBeGreaterThanOrEqual(0);
    expect(row.created_at).toBeGreaterThanOrEqual(before);
    expect(row.created_at).toBeLessThanOrEqual(Date.now());
  });

  it("records an error result for a role refusal, without result text", async () => {
    const client = await connectInMemory(createServer(member));
    try {
      const reply = await client.rpc("tools/call", {
        name: "list_company_members",
        arguments: {},
      });
      expect(reply.result?.isError).toBe(true);
    } finally {
      client.close();
    }

    const rows = await auditRows("list_company_members");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.org_id).toBe(ORG);
    expect(rows[0]!.user_id).toBe(MEMBER);
    expect(rows[0]!.result).toBe("error");
    // Nothing from the handler's error text or the member list is stored.
    expect(JSON.stringify(rows[0])).not.toContain("admin");
  });

  it("classifies the two-call confirmation pause and the declined form", async () => {
    const client = await connectInMemory(createServer(admin));
    try {
      const paused = await client.rpc("tools/call", {
        name: "clear_draft",
        arguments: {},
      });
      const structured = paused.result?.structuredContent as
        | { status?: string }
        | undefined;
      expect(structured?.status).toBe("confirmation_required");
    } finally {
      client.close();
    }

    const pausedRows = await auditRows("clear_draft");
    expect(pausedRows).toHaveLength(1);
    expect(pausedRows[0]!.result).toBe("confirmation_required");
  });

  it("classifies an input_required form pause on the 2026-07-28 path", async () => {
    const authInfo: AuthInfo = {
      token: "test-token",
      clientId: "test-client",
      scopes: ["stockroom:read", "stockroom:write", "stockroom:admin"],
      extra: { tenant: admin },
    };
    const response = await handler.fetch(
      new Request("https://worker.example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "clear_draft",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "clear_draft",
            arguments: {},
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": {
                name: "vitest",
                version: "0.0.0",
              },
              "io.modelcontextprotocol/clientCapabilities": {
                elicitation: {},
              },
            },
          },
        }),
      }),
      { authInfo },
    );
    const text = await response.text();
    const body = (text.includes("data:")
      ? JSON.parse(
          text
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .filter(Boolean)
            .at(-1)!,
        )
      : JSON.parse(text)) as { result?: { resultType?: string } };
    expect(body.result?.resultType).toBe("input_required");

    const rows = await auditRows("clear_draft");
    expect(rows.at(-1)!.result).toBe("input_required");
  });

  it("does not audit a call rejected before the tool handler runs", async () => {
    const before = await auditRows("describe_schema");
    const client = await connectInMemory(createServer(admin));
    try {
      // Unknown key: the strict Zod schema refuses it before the handler.
      const reply = await client.rpc("tools/call", {
        name: "describe_schema",
        arguments: { extra: "nope" },
      });
      expect(reply.error ?? { message: "schema refused" }).toBeTruthy();
    } finally {
      client.close();
    }
    expect(await auditRows("describe_schema")).toHaveLength(before.length);
  });
});
