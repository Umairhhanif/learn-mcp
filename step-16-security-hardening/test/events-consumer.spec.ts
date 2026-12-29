import { describe, expect, it } from "vitest";
import {
  EVENTS_DLQ,
  EVENTS_QUEUE,
  EventQueueMessageSchema,
  type EventQueueMessage,
} from "../src/event-queue";
import {
  handleEventsQueueBatch,
  processEventMessage,
  type EventQueueMessageLike,
} from "../src/events-consumer";
import type { Tenant } from "../src/tenant";

function fakeMessage(body: unknown) {
  const calls = { ack: 0, retry: 0 };
  const message: EventQueueMessageLike = {
    body,
    ack: () => {
      calls.ack++;
    },
    retry: () => {
      calls.retry++;
    },
  };
  return { message, calls };
}

function messageFor(orgId = "org-a"): EventQueueMessage {
  return {
    event: {
      eventId: "order.created:o-1",
      name: "order.created",
      timestamp: "2026-12-21T10:00:00.000Z",
      data: {
        orderId: "o-1",
        orderDate: "2026-12-21",
        customerName: "Amina Khan",
        total: 10,
        currency: "PKR",
      },
    },
    tenant: { orgId, userId: "user-a", requestId: "req-1" },
    position: { at: "2026-12-21T10:00:00.000Z", id: "order.created:o-1" },
  };
}

function member(orgId: string, userId: string): Tenant {
  return { orgId, userId, role: "member", tier: "shared" };
}

describe("events queue consumer", () => {
  it("rejects a message whose event ID and outbox position differ", () => {
    const message = messageFor();
    const parsed = EventQueueMessageSchema.safeParse({
      ...message,
      position: { ...message.position, id: "order.created:other" },
    });
    expect(parsed.success).toBe(false);
  });

  it("acks a valid event after fanning it out only to its own company", async () => {
    const { message, calls } = fakeMessage(messageFor("org-a"));
    const fanOuts: Array<{ orgId: string; eventId: string }> = [];
    const logs: string[] = [];
    await processEventMessage(message, {
      resolveUser: async (orgId, userId) => member(orgId, userId),
      fanOut: async (orgId, payload) => {
        fanOuts.push({ orgId, eventId: payload.event.eventId });
      },
      log: (line) => logs.push(line),
    });
    expect(calls).toEqual({ ack: 1, retry: 0 });
    expect(fanOuts).toEqual([{ orgId: "org-a", eventId: "order.created:o-1" }]);
    expect(logs).toEqual([]);
  });

  it("drops a malformed message without retrying", async () => {
    const { message, calls } = fakeMessage({ nope: true });
    const logs: string[] = [];
    let fannedOut = false;
    await processEventMessage(message, {
      fanOut: async () => {
        fannedOut = true;
      },
      log: (line) => logs.push(line),
    });
    expect(calls).toEqual({ ack: 1, retry: 0 });
    expect(fannedOut).toBe(false);
    expect(logs[0]).toMatch(/malformed/);
  });

  it("drops an event when its user is no longer a member of the company", async () => {
    for (const resolveUser of [
      async () => null,
      async () => member("org-b", "user-a"),
      async () => ({ ...member("org-a", "user-a"), role: "guest" }),
    ]) {
      const { message, calls } = fakeMessage(messageFor("org-a"));
      let fannedOut = false;
      const logs: string[] = [];
      await processEventMessage(message, {
        resolveUser,
        fanOut: async () => {
          fannedOut = true;
        },
        log: (line) => logs.push(line),
      });
      expect(calls).toEqual({ ack: 1, retry: 0 });
      expect(fannedOut).toBe(false);
      expect(logs[0]).toMatch(/no longer has access/);
    }
  });

  it("retries when the membership check or fan-out fails transiently", async () => {
    const membership = fakeMessage(messageFor());
    await processEventMessage(membership.message, {
      resolveUser: async () => {
        throw new Error("D1 unavailable");
      },
      fanOut: async () => undefined,
      log: () => undefined,
    });
    expect(membership.calls).toEqual({ ack: 0, retry: 1 });

    const fanOut = fakeMessage(messageFor());
    await processEventMessage(fanOut.message, {
      resolveUser: async (orgId, userId) => member(orgId, userId),
      fanOut: async () => {
        throw new Error("Durable Object unavailable");
      },
      log: () => undefined,
    });
    expect(fanOut.calls).toEqual({ ack: 0, retry: 1 });
  });

  it("routes the events queue and acks dead-letter and unknown queue messages", async () => {
    const good = fakeMessage(messageFor());
    const bad = fakeMessage("not a message");
    const dlqLogs: string[] = [];
    await handleEventsQueueBatch(
      { queue: EVENTS_QUEUE, messages: [good.message, bad.message] },
      {
        resolveUser: async (orgId, userId) => member(orgId, userId),
        fanOut: async () => undefined,
        log: () => undefined,
      },
    );
    expect(good.calls).toEqual({ ack: 1, retry: 0 });
    expect(bad.calls).toEqual({ ack: 1, retry: 0 });

    const dead = fakeMessage(messageFor());
    await handleEventsQueueBatch(
      { queue: EVENTS_DLQ, messages: [dead.message] },
      { log: (line) => dlqLogs.push(line) },
    );
    expect(dead.calls).toEqual({ ack: 1, retry: 0 });
    expect(dlqLogs[0]).toMatch(/dead-letter message for order\.created:o-1/);

    const unknown = fakeMessage(messageFor());
    await handleEventsQueueBatch(
      { queue: "some-other-queue", messages: [unknown.message] },
      { log: () => undefined },
    );
    expect(unknown.calls).toEqual({ ack: 1, retry: 0 });
  });
});
