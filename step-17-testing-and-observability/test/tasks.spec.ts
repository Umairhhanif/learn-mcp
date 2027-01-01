import type { AuthInfo } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { handler } from "../src/index";
import type { Tenant } from "../src/tenant";

const tenant: Tenant = {
  userId: "user-task",
  orgId: "org-task",
  role: "member",
  tier: "shared",
};

type Reply = {
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
};

// Drive the real 2026-07-28 HTTP path, where Tasks is declared in the
// per-request _meta envelope (the 2025 initialize handshake predates it).
async function modernRpc(
  method: string,
  params: Record<string, unknown>,
  clientCapabilities: Record<string, unknown>,
): Promise<Reply> {
  const authInfo: AuthInfo = {
    token: "test-token",
    clientId: "test-client",
    scopes: ["stockroom:read", "stockroom:write", "stockroom:admin"],
    extra: { tenant },
  };
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (method === "tools/call" && typeof params.name === "string") {
    headers["mcp-name"] = params.name;
  }
  if (
    (method === "tasks/get" ||
      method === "tasks/update" ||
      method === "tasks/cancel") &&
    typeof params.taskId === "string"
  ) {
    headers["mcp-name"] = params.taskId;
  }
  const response = await handler.fetch(
    new Request("https://worker.example.com/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "vitest",
              version: "0.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
          },
        },
      }),
    }),
    { authInfo },
  );
  const text = await response.text();
  if (
    (response.headers.get("content-type") ?? "").includes("text/event-stream")
  ) {
    const lines = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(lines.at(-1)!);
  }
  return JSON.parse(text);
}

describe("Tasks extension wiring", () => {
  it("advertises the tasks extension on server/discover", async () => {
    const reply = await modernRpc("server/discover", {}, {});
    const capabilities = reply.result?.capabilities as {
      extensions?: Record<string, unknown>;
    };
    expect(capabilities.extensions?.["io.modelcontextprotocol/tasks"]).toEqual(
      {},
    );
  });

  it("answers tasks/get without the Tasks capability with -32021", async () => {
    const reply = await modernRpc("tasks/get", { taskId: "rpt_x" }, {});
    expect(reply.error?.code).toBe(-32021);
    expect(reply.error?.data).toEqual({
      requiredCapabilities: {
        extensions: { "io.modelcontextprotocol/tasks": {} },
      },
    });
  });

  it("answers tasks/update and tasks/cancel without the Tasks capability with -32021", async () => {
    const update = await modernRpc(
      "tasks/update",
      { taskId: "rpt_x", inputResponses: {} },
      {},
    );
    expect(update.error?.code).toBe(-32021);
    expect(update.error?.data).toEqual({
      requiredCapabilities: {
        extensions: { "io.modelcontextprotocol/tasks": {} },
      },
    });

    const cancel = await modernRpc("tasks/cancel", { taskId: "rpt_x" }, {});
    expect(cancel.error?.code).toBe(-32021);
    expect(cancel.error?.data).toEqual({
      requiredCapabilities: {
        extensions: { "io.modelcontextprotocol/tasks": {} },
      },
    });
  });

  it("tells a client without Tasks to use start_sales_report instead of starting a task", async () => {
    const reply = await modernRpc(
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { year: 2025 },
      },
      {},
    );
    const result = reply.result as {
      isError?: boolean;
      content?: Array<{ type?: string; text?: string }>;
    };
    expect(reply.error).toBeUndefined();
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain("start_sales_report");
    expect(result.content?.[0]?.text).toContain("io.modelcontextprotocol/tasks");
  });

  it("rejects invalid task input before touching the database", async () => {
    const capabilities = {
      extensions: { "io.modelcontextprotocol/tasks": {} },
    };
    const toolError = (reply: Reply) => {
      const result = reply.result as { isError?: boolean; content?: Array<{ text?: string }> };
      expect(reply.error).toBeUndefined();
      expect(result.isError).toBe(true);
      expect(result.content?.[0]?.text).toMatch(/Input validation error/);
    };

    for (const args of [
      { year: 2025, months: 25 },
      { year: 1999, months: 12 },
      { year: 2025, orgId: "org-other" },
    ]) {
      toolError(
        await modernRpc(
          "tools/call",
          { name: "generate_sales_report", arguments: args },
          capabilities,
        ),
      );
    }

    const missingTask = await modernRpc(
      "tasks/get",
      { taskId: "" },
      capabilities,
    );
    expect(missingTask.error?.code).toBe(-32602);

    const extraTaskParam = await modernRpc(
      "tasks/cancel",
      { taskId: "rpt_x", orgId: "org-other" },
      capabilities,
    );
    expect(extraTaskParam.error?.code).toBe(-32602);
  });
});
