import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/index";
import { logToolCall, withSpan } from "../src/observability";
import type { Tenant } from "../src/tenant";
import { migrate, seedCompany } from "./auth-db";
import { connectInMemory } from "./mcp-client";

// Prompt 5: every tool call emits one JSON log line with routing and timing
// fields only (never arguments, results or secrets), and custom spans wrap
// database, queue and workflow work.

const ORG = "org-observability";
const ADMIN = "user-observability-admin";
const MEMBER = "user-observability-member";

const admin: Tenant = {
  orgId: ORG,
  userId: ADMIN,
  role: "admin",
  tier: "shared",
};
const member: Tenant = {
  orgId: ORG,
  userId: MEMBER,
  role: "member",
  tier: "shared",
};

beforeAll(async () => {
  await migrate();
  await seedCompany(ORG, ADMIN, "admin");
  await seedCompany(ORG, MEMBER, "member");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("structured tool-call logs", () => {
  it("writes one JSON line with only routing and timing fields", () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });

    logToolCall({
      tool: "list_orders",
      orgId: ORG,
      userId: ADMIN,
      durationMs: 12.6,
      result: "ok",
    });

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.event).toBe("tool_call");
    expect(parsed.tool).toBe("list_orders");
    expect(parsed.orgId).toBe(ORG);
    expect(parsed.userId).toBe(ADMIN);
    expect(parsed.durationMs).toBe(13);
    expect(parsed.result).toBe("ok");
    expect(typeof parsed.at).toBe("string");
    // Only these keys: no arguments, no result content, no secret fields.
    expect(Object.keys(parsed).sort()).toEqual([
      "at",
      "durationMs",
      "event",
      "orgId",
      "result",
      "tool",
      "userId",
    ]);
  });

  it("logs a failed tool call with an error type on console.error", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      errors.push(String(line));
    });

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

    const line = errors
      .map((text) => {
        try {
          return JSON.parse(text) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find(
        (entry) =>
          entry?.event === "tool_call" &&
          entry.tool === "list_company_members",
      );
    expect(line).toBeDefined();
    expect(line?.orgId).toBe(ORG);
    expect(line?.userId).toBe(MEMBER);
    expect(line?.result).toBe("error");
    expect(line?.errorType).toBe("tool_error");
    expect(typeof line?.durationMs).toBe("number");
  });

  it("logs a successful tool call from the MCP handler as JSON", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      logs.push(String(line));
    });

    const client = await connectInMemory(createServer(admin));
    try {
      const reply = await client.rpc("tools/call", {
        name: "list_my_companies",
        arguments: {},
      });
      expect(reply.error).toBeUndefined();
    } finally {
      client.close();
    }

    const line = logs
      .map((text) => {
        try {
          return JSON.parse(text) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find(
        (entry) =>
          entry?.event === "tool_call" && entry.tool === "list_my_companies",
      );
    expect(line).toBeDefined();
    expect(line?.userId).toBe(ADMIN);
    expect(line?.result).toBe("ok");
    expect(line?.errorType).toBeUndefined();
  });
});

describe("custom spans", () => {
  it("returns the callback result and propagates errors", async () => {
    await expect(
      withSpan("test.span", { "test.key": "value" }, async () => 42),
    ).resolves.toBe(42);

    await expect(
      withSpan("test.span", {}, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
  });
});
