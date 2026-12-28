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
    scopes: [],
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
});
