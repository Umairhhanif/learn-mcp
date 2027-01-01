import { exports } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import { attachEvents } from "../src/events-extension";
import { createServer } from "../src/index";
import { connectInMemory } from "./mcp-client";
import { migrate, seedCompany } from "./auth-db";
import type { Tenant } from "../src/tenant";

// Prompt 6 (R7): the unauthenticated OAuth pages have a per-IP rate limit
// (60 page requests per minute), and the Tasks/Events extension write methods
// share the per-user write window with the write tools (20 per minute).

const ORIGIN = "https://worker.example.com";
const PAGE_LIMIT = 60;

beforeAll(async () => {
  await migrate();
  await seedCompany("org-rate-limit-tool", "user-rate-limit-tool", "admin");
});

async function signInFrom(ip: string): Promise<Response> {
  return exports.default!.fetch(
    new Request(`${ORIGIN}/sign-in`, {
      headers: { "cf-connecting-ip": ip },
      redirect: "manual",
    }),
  );
}

describe("per-IP limit on the public OAuth pages", () => {
  it("returns 429 with Retry-After once one IP exhausts its page budget", async () => {
    const ip = "198.51.100.10";
    for (let i = 0; i < PAGE_LIMIT; i++) {
      const response = await signInFrom(ip);
      expect(response.status, `request ${i + 1}`).toBe(200);
    }

    const limited = await signInFrom(ip);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(limited.headers.get("cache-control")).toBe("no-store");
    expect(await limited.text()).toMatch(/Too many requests/);

    // Another IP has its own budget.
    const other = await signInFrom("198.51.100.11");
    expect(other.status).toBe(200);
  });

  it("does not count /api/auth/ or /mcp against the page budget", async () => {
    // A fresh IP: the page limit must not fire for an API path even after
    // many requests, and a page request from it still succeeds afterwards.
    const ip = "198.51.100.12";
    for (let i = 0; i < PAGE_LIMIT + 5; i++) {
      const response = await exports.default!.fetch(
        new Request(`${ORIGIN}/api/auth/ok`, {
          headers: { "cf-connecting-ip": ip },
        }),
      );
      // Better Auth answers 404 for that path; what matters is it is not 429.
      expect(response.status).not.toBe(429);
    }
    const page = await signInFrom(ip);
    expect(page.status).toBe(200);
  });
});

describe("per-user limit on write tools", () => {
  it("refuses clear_draft after 20 write calls in the window", async () => {
    const tenant: Tenant = {
      orgId: "org-rate-limit-tool",
      userId: "user-rate-limit-tool",
      role: "admin",
      tier: "shared",
    };
    const client = await connectInMemory(createServer(tenant));
    try {
      // The fallback confirmation pause counts as a write call, so 20 paused
      // calls use the whole window without touching Postgres or the draft.
      for (let i = 0; i < 20; i++) {
        const reply = await client.rpc("tools/call", {
          name: "clear_draft",
          arguments: {},
        });
        expect(
          (reply.result?.structuredContent as { status?: string } | undefined)
            ?.status,
          `call ${i + 1}`,
        ).toBe("confirmation_required");
      }
      const limited = await client.rpc("tools/call", {
        name: "clear_draft",
        arguments: {},
      });
      expect(limited.result?.isError).toBe(true);
      const text = JSON.stringify(limited.result?.content);
      expect(text).toMatch(/Rate limit reached/);
      expect(text).toMatch(/20 write calls per minute/);
    } finally {
      client.close();
    }
  });
});

describe("per-user limit on extension write methods", () => {
  it("refuses events/subscribe after 20 write calls in the window", async () => {
    const tenant: Tenant = {
      orgId: "org-rate-limit",
      userId: "user-rate-limit",
      role: "member",
      tier: "shared",
    };
    const server = new McpServer({ name: "test-rate-limit", version: "0.0.0" });
    attachEvents(server, tenant, {
      validateWebhookUrl: async (url) => new URL(url),
    });
    const client = await connectInMemory(server);
    try {
      // A bad secret passes the params schema (a string under 200 chars) and
      // reaches the handler, where the rate limit is counted first and the
      // secret check then refuses without touching Durable Object storage.
      const params = {
        name: "order.created",
        delivery: {
          mode: "webhook",
          url: "https://hooks.example.com/order",
          secret: "not-a-webhook-secret",
        },
      };
      for (let i = 0; i < 20; i++) {
        const reply = await client.rpc("events/subscribe", params);
        expect(reply.error?.message, `call ${i + 1}`).toMatch(/whsec_/);
      }
      const limited = await client.rpc("events/subscribe", params);
      expect(limited.error?.code).toBe(-32603);
      expect(limited.error?.message).toMatch(/Rate limit reached/);
      expect(limited.error?.message).toMatch(/20 write calls per minute/);
    } finally {
      client.close();
    }
  });
});
