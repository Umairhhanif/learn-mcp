import { z } from "zod";
import { EventOccurrenceSchema } from "./events";

// The event queue runs beside the step 12 order-import queue. Its names
// include the step number because a queue has one consumer: a later step
// copying this Worker must not take this step's messages.
export const EVENTS_QUEUE = "learn-mcp-step-16-events";
export const EVENTS_DLQ = "learn-mcp-step-16-events-dlq";

// The step 7 tenant envelope travels with every background message. The
// company here is the company that owns the event; the user and request say
// who caused it. No handler trusts the company from the event payload.
export const TenantEnvelopeSchema = z
  .object({
    orgId: z.string().trim().min(1).max(128),
    userId: z.string().trim().min(1).max(128),
    requestId: z.string().trim().min(1).max(128),
  })
  .strict();
export type EventTenantEnvelope = z.infer<typeof TenantEnvelopeSchema>;

// Where the occurrence sits in the outbox, so a poll cursor or webhook
// watermark can point at it without guessing from the millisecond timestamp.
export const OutboxPositionSchema = z
  .object({
    at: z.string().min(1).max(80),
    id: z.string().max(300),
  })
  .strict();
export type OutboxPosition = z.infer<typeof OutboxPositionSchema>;

// One queue message carries one client-facing occurrence plus the tenant
// envelope and the outbox position. The envelope is for the Worker's consumer;
// it is not part of the occurrence a client receives.
export const EventQueueMessageSchema = z
  .object({
    event: EventOccurrenceSchema,
    tenant: TenantEnvelopeSchema,
    position: OutboxPositionSchema,
  })
  .strict()
  .refine((message) => message.event.eventId === message.position.id, {
    message: "The event ID and outbox position must name the same event",
  });
export type EventQueueMessage = z.infer<typeof EventQueueMessageSchema>;
