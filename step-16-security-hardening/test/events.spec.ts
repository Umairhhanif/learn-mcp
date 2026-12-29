import { describe, expect, it } from "vitest";
import {
  EVENT_DEFINITIONS,
  EventSubscriptionArgumentsSchema,
  ListRecentEventsInputSchema,
  ListRecentEventsOutputSchema,
  listEventDefinitions,
  OrderCreatedPayloadSchema,
  orderCreatedEventId,
  SalesThresholdReachedPayloadSchema,
  salesThresholdReachedEventId,
} from "../src/events";

describe("event definitions", () => {
  it("advertises both events with all delivery modes and JSON Schemas", () => {
    const listed = listEventDefinitions();
    expect(listed.map((event) => event.name)).toEqual([
      "order.created",
      "sales.threshold_reached",
    ]);
    for (const event of listed) {
      expect(event.delivery).toEqual(["poll", "push", "webhook"]);
      expect(event.description.length).toBeGreaterThan(20);
      expect(event.inputSchema).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
      expect(event.payloadSchema).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
      expect(event.payloadSchema).not.toHaveProperty("$schema");
    }
  });

  it("keeps payloads small and rejects extra fields", () => {
    const order = {
      orderId: "o-1",
      orderDate: "2026-12-21",
      customerName: "Ayesha Traders",
      total: 4200,
      currency: "PKR" as const,
    };
    expect(OrderCreatedPayloadSchema.parse(order)).toEqual(order);
    expect(
      OrderCreatedPayloadSchema.safeParse({
        ...order,
        customerEmail: "ayesha@example.com",
      }).success,
    ).toBe(false);
    for (const field of ["customerEmail", "phone", "address", "notes"]) {
      expect(OrderCreatedPayloadSchema.shape).not.toHaveProperty(field);
    }

    const threshold = {
      month: "2026-12",
      total: 512_000,
      threshold: 500_000,
      currency: "PKR" as const,
    };
    expect(SalesThresholdReachedPayloadSchema.parse(threshold)).toEqual(
      threshold,
    );
    expect(
      SalesThresholdReachedPayloadSchema.safeParse({
        ...threshold,
        month: "2026-13",
      }).success,
    ).toBe(false);
  });

  it("accepts no subscription arguments, so a client cannot pick a company", () => {
    expect(EventSubscriptionArgumentsSchema.parse({})).toEqual({});
    expect(
      EventSubscriptionArgumentsSchema.safeParse({ orgId: "org-b" }).success,
    ).toBe(false);
    expect(
      EVENT_DEFINITIONS.every(
        (event) => event.inputSchema === EventSubscriptionArgumentsSchema,
      ),
    ).toBe(true);
  });

  it("builds stable deduplication event IDs", () => {
    expect(orderCreatedEventId("o-1")).toBe("order.created:o-1");
    expect(salesThresholdReachedEventId("2026-12", 500_000)).toBe(
      "sales.threshold_reached:2026-12:500000",
    );
  });

  it("lists recent events only for the verified company and accepts no company argument", () => {
    expect(ListRecentEventsInputSchema.parse({})).toEqual({});
    expect(
      ListRecentEventsInputSchema.parse({
        eventName: "order.created",
        limit: 5,
      }),
    ).toEqual({ eventName: "order.created", limit: 5 });
    for (const extra of [
      { orgId: "org-b" },
      { userId: "user-b" },
      { eventName: "order.deleted" },
      { limit: 0 },
      { limit: 101 },
    ]) {
      expect(ListRecentEventsInputSchema.safeParse(extra).success).toBe(false);
    }

    const listed = ListRecentEventsOutputSchema.parse({
      events: [
        {
          eventId: "order.created:o-1",
          name: "order.created",
          timestamp: "2026-12-21T09:14:02.000Z",
          data: {
            orderId: "o-1",
            orderDate: "2026-12-21",
            customerName: "Amina Khan",
            total: 4500,
            currency: "PKR",
          },
        },
      ],
    });
    expect(listed.events).toHaveLength(1);
    expect(
      ListRecentEventsOutputSchema.safeParse({ events: [], orgId: "org-b" })
        .success,
    ).toBe(false);
  });
});
