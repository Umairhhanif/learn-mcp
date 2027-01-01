import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { EventOccurrence } from "../src/events";
import {
  companyEvents,
  signWebhook,
  subscriptionId,
  type WebhookDeliveryDeps,
} from "../src/event-subscriptions";
import type { Tenant } from "../src/tenant";
import { validateWebhookUrl } from "../src/webhook-url";

const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;

function member(orgId: string, userId: string): Tenant {
  return { orgId, userId, role: "member", tier: "shared" };
}

function orderCreated(orgId: string, eventId: string): EventOccurrence {
  return {
    eventId: `order.created:${eventId}`,
    name: "order.created",
    timestamp: new Date().toISOString(),
    data: {
      orderId: eventId,
      orderDate: "2026-12-21",
      customerName: "Amina Khan",
      total: 12,
      currency: "PKR",
    },
  };
}

describe("CompanyEvents Durable Object", () => {
  it("derives a stable subscription ID from user, URL, event name and arguments", async () => {
    const first = await subscriptionId(
      "user-1",
      "https://hooks.example.com/order",
      "order.created",
    );
    const same = await subscriptionId(
      "user-1",
      "https://hooks.example.com/order",
      "order.created",
      {},
    );
    const otherUser = await subscriptionId(
      "user-2",
      "https://hooks.example.com/order",
      "order.created",
    );
    expect(first).toBe(same);
    expect(first).not.toBe(otherUser);
    expect(first).toMatch(/^sub_[0-9a-f]{32}$/);
  });

  it("rejects a non-https or private literal URL and a bad secret on subscribe", async () => {
    const stub = companyEvents({ orgId: "org-events-reject" });
    await runInDurableObject(stub, async (instance) => {
      await expect(
        instance.subscribe({
          userId: "user-1",
          eventName: "order.created",
          url: "http://hooks.example.com/hook",
          secret: SECRET,
        }),
      ).rejects.toThrow(/https/);
      await expect(
        instance.subscribe({
          userId: "user-1",
          eventName: "order.created",
          url: "https://127.0.0.1/hook",
          secret: SECRET,
        }),
      ).rejects.toThrow(/private or local/);
      await expect(
        instance.subscribe({
          userId: "user-1",
          eventName: "order.created",
          url: "https://hooks.example.com/hook",
          secret: "not-a-secret",
        }),
      ).rejects.toThrow(/whsec_/);
    });
  });

  it("delivers a signed webhook with redirects disabled and ignores a duplicate delivery", async () => {
    const orgId = "org-events-deliver";
    const stub = companyEvents({ orgId });
    const granted = await stub.subscribe({
      userId: "user-1",
      eventName: "order.created",
      url: "https://hooks.example.com/order",
      secret: SECRET,
      ttlMs: 60_000,
    });
    expect(granted.id).toMatch(/^sub_/);
    expect(granted.refreshBefore).not.toBeNull();

    const event = orderCreated(orgId, "o-1");
    const position = { at: event.timestamp, id: event.eventId };
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const deps: WebhookDeliveryDeps = {
      now: Date.parse(event.timestamp) + 1000,
      resolveHost: async () => ["93.184.216.34"],
      resolveUser: async (org, user) =>
        org === orgId && user === "user-1" ? member(org, user) : null,
      fetch: async (input, init) => {
        calls.push({ url: String(input), init: init ?? {} });
        return new Response(null, { status: 204 });
      },
    };

    const result = await runInDurableObject(stub, (instance) =>
      instance.fanOut(event, position, deps),
    );
    expect(result).toMatchObject({
      matched: 1,
      dropped: 0,
      delivered: 1,
      failed: 0,
      duplicate: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://hooks.example.com/order");
    expect(calls[0]!.init.redirect).toBe("manual");
    expect(calls[0]!.init.method).toBe("POST");

    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("x-mcp-subscription-id")).toBe(granted.id);
    // The user's token was made for this server only; it never goes to a
    // webhook receiver. The signature signs the body with the subscription's
    // own secret instead.
    expect(headers.get("authorization")).toBeNull();
    const body = String(calls[0]!.init.body);
    const webhookId = headers.get("webhook-id")!;
    const timestamp = headers.get("webhook-timestamp")!;
    const expectedSignature = await signWebhook(
      SECRET,
      `${webhookId}.${timestamp}.${body}`,
    );
    expect(headers.get("webhook-signature")).toBe(`v1,${expectedSignature}`);
    expect(JSON.parse(body)).toMatchObject({
      eventId: event.eventId,
      name: "order.created",
      cursor: `${event.timestamp}|${event.eventId}`,
      data: { orderId: "o-1", total: 12 },
    });

    // The same event delivered twice (queue redelivery) is ignored.
    const duplicate = await runInDurableObject(stub, (instance) =>
      instance.fanOut(event, position, deps),
    );
    expect(duplicate.duplicate).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("never delivers one company's event to another company's subscribers", async () => {
    const orgA = "org-events-isolation-a";
    const orgB = "org-events-isolation-b";
    const stubA = companyEvents({ orgId: orgA });
    const stubB = companyEvents({ orgId: orgB });
    expect(stubA.id.toString()).not.toBe(stubB.id.toString());

    await stubA.subscribe({
      userId: "user-a",
      eventName: "order.created",
      url: "https://hooks.example.com/a",
      secret: SECRET,
    });

    const calls: string[] = [];
    const event = orderCreated(orgA, "o-a1");
    const deps: WebhookDeliveryDeps = {
      now: Date.parse(event.timestamp) + 1000,
      resolveHost: async () => ["93.184.216.34"],
      resolveUser: async (org, user) =>
        org === orgA && user === "user-a"
          ? member(orgA, "user-a")
          : org === orgB && user === "user-b"
            ? member(orgB, "user-b")
            : null,
      fetch: async (input) => {
        calls.push(String(input));
        return new Response(null, { status: 200 });
      },
    };
    const position = { at: event.timestamp, id: event.eventId };

    // B's object has no subscription for A's event, so nothing is sent.
    const fromB = await runInDurableObject(stubB, (instance) =>
      instance.fanOut(event, position, deps),
    );
    expect(fromB).toMatchObject({ matched: 0, delivered: 0, duplicate: false });
    expect(calls).toHaveLength(0);

    const fromA = await runInDurableObject(stubA, (instance) =>
      instance.fanOut(event, position, deps),
    );
    expect(fromA).toMatchObject({ matched: 1, delivered: 1 });
    expect(calls).toEqual(["https://hooks.example.com/a"]);
  });

  it("drops a subscription whose user was removed from the company", async () => {
    const orgId = "org-events-removed";
    const stub = companyEvents({ orgId });
    await stub.subscribe({
      userId: "user-gone",
      eventName: "order.created",
      url: "https://hooks.example.com/gone",
      secret: SECRET,
    });
    const event = orderCreated(orgId, "o-gone");
    const calls: string[] = [];
    const deps: WebhookDeliveryDeps = {
      now: Date.parse(event.timestamp) + 1000,
      resolveHost: async () => ["93.184.216.34"],
      resolveUser: async () => null,
      fetch: async (input) => {
        calls.push(String(input));
        return new Response(null, { status: 200 });
      },
    };
    const result = await runInDurableObject(stub, (instance) =>
      instance.fanOut(event, { at: event.timestamp, id: event.eventId }, deps),
    );
    expect(result).toMatchObject({
      matched: 0,
      dropped: 1,
      delivered: 0,
      failed: 0,
    });
    expect(calls).toHaveLength(0);

    // The subscription is gone, so re-subscribing requires a fresh call and
    // the old URL receives nothing if the user is restored later.
    const after = await runInDurableObject(stub, (instance) =>
      instance.fanOut(
        orderCreated(orgId, "o-gone-2"),
        { at: event.timestamp, id: "order.created:o-gone-2" },
        deps,
      ),
    );
    expect(after.matched).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("re-validates DNS at delivery, records failures and never throws", async () => {
    const orgId = "org-events-dns";
    const stub = companyEvents({ orgId });
    await stub.subscribe({
      userId: "user-1",
      eventName: "order.created",
      url: "https://rebind.example.com/hook",
      secret: SECRET,
    });
    const event = orderCreated(orgId, "o-dns");
    const position = { at: event.timestamp, id: event.eventId };
    const calls: string[] = [];
    const base: WebhookDeliveryDeps = {
      now: Date.parse(event.timestamp) + 1000,
      resolveUser: async (org, user) => member(org, user),
      fetch: async (input) => {
        calls.push(String(input));
        return new Response(null, { status: 200 });
      },
    };

    // DNS now points at a private address: the delivery is refused before fetch.
    const blocked = await runInDurableObject(stub, (instance) =>
      instance.fanOut(event, position, {
        ...base,
        resolveHost: async () => ["10.0.0.9"],
      }),
    );
    expect(blocked).toMatchObject({ matched: 1, delivered: 0, failed: 1 });
    expect(calls).toHaveLength(0);

    // A non-2xx response is a recorded failure, not an exception.
    const event2 = orderCreated(orgId, "o-dns-2");
    const failed = await runInDurableObject(stub, (instance) =>
      instance.fanOut(
        event2,
        { at: event2.timestamp, id: event2.eventId },
        {
          ...base,
          resolveHost: async () => ["93.184.216.34"],
          fetch: async () => new Response(null, { status: 302 }),
        },
      ),
    );
    expect(failed).toMatchObject({ matched: 1, delivered: 0, failed: 1 });
  });

  it("refuses delivery when DNS turns private after subscribe validation", async () => {
    const orgId = "org-events-rebind";
    const stub = companyEvents({ orgId });
    const answers = [["93.184.216.34"], ["10.0.0.9"]];
    let lookups = 0;
    const resolveHost = async () => answers[lookups++]!;

    // The events/subscribe tool checks DNS with validateWebhookUrl before it
    // stores the subscription; at that moment the host is public.
    await validateWebhookUrl("https://rebind.example.com/hook", {
      resolveHost,
    });
    await stub.subscribe({
      userId: "user-1",
      eventName: "order.created",
      url: "https://rebind.example.com/hook",
      secret: SECRET,
    });

    const event = orderCreated(orgId, "o-rebind");
    const calls: string[] = [];
    const result = await runInDurableObject(stub, (instance) =>
      instance.fanOut(
        event,
        { at: event.timestamp, id: event.eventId },
        {
          now: Date.parse(event.timestamp) + 1000,
          resolveHost,
          resolveUser: async (org, user) => member(org, user),
          fetch: async (input) => {
            calls.push(String(input));
            return new Response(null, { status: 200 });
          },
        },
      ),
    );
    expect(lookups).toBe(2);
    expect(result).toMatchObject({ matched: 1, delivered: 0, failed: 1 });
    expect(calls).toHaveLength(0);
  });

  it("removes expired subscriptions when the object wakes up", async () => {
    const orgId = "org-events-expiry";
    const stub = companyEvents({ orgId });
    await stub.subscribe({
      userId: "user-1",
      eventName: "order.created",
      url: "https://hooks.example.com/expiring",
      secret: SECRET,
      ttlMs: 60_000,
    });
    const event = orderCreated(orgId, "o-expired");
    const calls: string[] = [];
    const result = await runInDurableObject(stub, (instance) =>
      instance.fanOut(
        event,
        { at: event.timestamp, id: event.eventId },
        {
          // Far past the granted 1-minute TTL.
          now: Date.parse(event.timestamp) + 120_000,
          resolveHost: async () => ["93.184.216.34"],
          resolveUser: async (org, user) => member(org, user),
          fetch: async (input) => {
            calls.push(String(input));
            return new Response(null, { status: 200 });
          },
        },
      ),
    );
    expect(result).toMatchObject({ matched: 0, delivered: 0 });
    expect(calls).toHaveLength(0);

    // Unsubscribing an expired or unknown subscription is harmless.
    expect(
      await stub.unsubscribe({
        userId: "user-1",
        eventName: "order.created",
        url: "https://hooks.example.com/expiring",
      }),
    ).toEqual({ removed: false });
  });
});
