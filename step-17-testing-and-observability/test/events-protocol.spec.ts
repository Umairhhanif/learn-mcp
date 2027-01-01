import type { AuthInfo } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { handler } from "../src/index";
import { companyEvents } from "../src/event-subscriptions";
import type { Tenant } from "../src/tenant";

const tenantA: Tenant = {
  userId: "user-events-shared",
  orgId: "org-events-protocol-a",
  role: "member",
  tier: "shared",
};
const tenantB: Tenant = {
  userId: "user-events-shared",
  orgId: "org-events-protocol-b",
  role: "member",
  tier: "shared",
};

type Reply = {
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
};

// Drive the real 2026-07-28 HTTP path for the Events extension, the way a
// modern client does: the company comes from the verified tenant on authInfo.
async function eventsRpc(
  tenant: Tenant,
  method: string,
  params: Record<string, unknown> = {},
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
            "io.modelcontextprotocol/clientCapabilities": {},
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

const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;

describe("Events extension protocol", () => {
  it("advertises the Events extension on server/discover", async () => {
    const reply = await eventsRpc(tenantA, "server/discover");
    const capabilities = reply.result?.capabilities as {
      extensions?: Record<string, unknown>;
    };
    expect(
      capabilities.extensions?.["io.modelcontextprotocol/events"],
    ).toEqual({});
  });

  it("lists the same event definitions to both companies", async () => {
    const a = await eventsRpc(tenantA, "events/list");
    const b = await eventsRpc(tenantB, "events/list");
    expect(a.error).toBeUndefined();
    expect(b.error).toBeUndefined();
    expect(a.result?.resultType).toBe("complete");
    expect(b.result).toEqual(a.result);
    const events = a.result?.events as Array<{
      name: string;
      delivery: string[];
      inputSchema: unknown;
      payloadSchema: unknown;
    }>;
    expect(events.map((event) => event.name)).toEqual([
      "order.created",
      "sales.threshold_reached",
    ]);
    for (const event of events) {
      expect(event.delivery).toEqual(["poll", "push", "webhook"]);
      expect(event.inputSchema).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
      expect(event.payloadSchema).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
    }
  });

  it("rejects bad poll parameters before reading the outbox", async () => {
    const unknown = await eventsRpc(tenantA, "events/poll", {
      name: "order.deleted",
    });
    expect(unknown.error?.code).toBe(-32602);

    const extraArgument = await eventsRpc(tenantA, "events/poll", {
      name: "order.created",
      arguments: { orgId: tenantB.orgId },
    });
    expect(extraArgument.error?.code).toBe(-32602);

    const badCursor = await eventsRpc(tenantA, "events/poll", {
      name: "order.created",
      cursor: "not-a-cursor",
    });
    expect(badCursor.error?.code).toBe(-32602);
    expect(badCursor.error?.message).toMatch(/cursor/i);

    const companyParam = await eventsRpc(tenantA, "events/poll", {
      name: "order.created",
      orgId: tenantB.orgId,
    });
    expect(companyParam.error?.code).toBe(-32602);
  });

  it("tells a push-only client that events/stream is unavailable", async () => {
    const reply = await eventsRpc(tenantA, "events/stream", {
      name: "order.created",
    });
    expect(reply.error?.message).toMatch(/Push delivery is not available/);
    expect(reply.error?.message).toMatch(/events\/poll/);
  });

  it("rejects a malformed webhook subscription with a clear error", async () => {
    const badSecret = await eventsRpc(tenantA, "events/subscribe", {
      name: "order.created",
      delivery: {
        mode: "webhook",
        url: "https://hooks.example.com/stockroom",
        secret: "not-a-secret",
      },
    });
    expect(badSecret.error?.code).toBe(-32602);
    expect(badSecret.error?.message).toMatch(/whsec_/);

    const unknownEvent = await eventsRpc(tenantA, "events/subscribe", {
      name: "order.deleted",
      delivery: {
        mode: "webhook",
        url: "https://hooks.example.com/stockroom",
        secret: SECRET,
      },
    });
    expect(unknownEvent.error?.code).toBe(-32602);

    const wrongMode = await eventsRpc(tenantA, "events/subscribe", {
      name: "order.created",
      delivery: {
        mode: "poll",
        url: "https://hooks.example.com/stockroom",
        secret: SECRET,
      },
    });
    expect(wrongMode.error?.code).toBe(-32602);
  });

  it("unsubscribes only the caller's company, even with the same user ID", async () => {
    const url = "https://hooks.example.com/shared-hook";
    const stubA = companyEvents(tenantA);
    const stubB = companyEvents(tenantB);
    await stubA.subscribe({
      userId: tenantA.userId,
      eventName: "order.created",
      url,
      secret: SECRET,
    });
    await stubB.subscribe({
      userId: tenantB.userId,
      eventName: "order.created",
      url,
      secret: SECRET,
    });

    const reply = await eventsRpc(tenantA, "events/unsubscribe", {
      name: "order.created",
      arguments: {},
      delivery: { url },
    });
    expect(reply.error).toBeUndefined();
    expect(reply.result?.resultType).toBe("complete");

    // A's subscription is gone; B's is untouched in its own Durable Object.
    expect(
      await stubA.unsubscribe({
        userId: tenantA.userId,
        eventName: "order.created",
        url,
      }),
    ).toEqual({ removed: false });
    expect(
      await stubB.unsubscribe({
        userId: tenantB.userId,
        eventName: "order.created",
        url,
      }),
    ).toEqual({ removed: true });
  });

  it("rejects a company parameter on unsubscribe", async () => {
    const reply = await eventsRpc(tenantA, "events/unsubscribe", {
      name: "order.created",
      arguments: {},
      delivery: { url: "https://hooks.example.com/x" },
      orgId: tenantB.orgId,
    });
    expect(reply.error?.code).toBe(-32602);
  });
});
