import { env } from "cloudflare:workers";
import { markOutboxEnqueued, readPendingOutbox } from "./db/outbox";
import {
  EVENTS_DLQ,
  EVENTS_QUEUE,
  EventQueueMessageSchema,
  type EventQueueMessage,
} from "./event-queue";
import { companyEvents } from "./event-subscriptions";
import { withSpan } from "./observability";
import { redactError } from "./redact";
import { resolveTenant, type Tenant } from "./tenant";

// The outbox publisher and the events queue consumer.
//
// Live path: create_order / submit_draft commit the order and its outbox
// rows in one Neon transaction, then call publishPendingEvents. That reads
// the company's pending rows, sends them to the EVENTS queue, and only marks
// them enqueued once the queue has accepted every message. If the send fails,
// the rows stay pending (never lost) and the next publish call or poll
// replays them.
//
// Background path: the Worker's queue() handler calls handleEventsQueueBatch.
// Each message is validated, its tenant envelope is re-checked against the
// user's current membership, and the company's CompanyEvents object fans it
// out to that company's subscribers only.

const SEND_BATCH_LIMIT = 100;

export type EventMessageSender = (
  messages: EventQueueMessage[],
) => Promise<void>;

/** Default sender: the EVENTS producer binding in cloudflare.config.ts. */
export async function sendEventMessages(
  messages: EventQueueMessage[],
): Promise<void> {
  return withSpan(
    "queue.send events",
    {
      "messaging.system": "cloudflare-queues",
      "messaging.destination.name": EVENTS_QUEUE,
      "messaging.batch.message_count": messages.length,
    },
    async () => {
      const queue = env.EVENTS as Queue<EventQueueMessage> | undefined;
      if (!queue) {
        throw new Error("EVENTS queue binding is not configured");
      }
      for (let start = 0; start < messages.length; start += SEND_BATCH_LIMIT) {
        const chunk = messages.slice(start, start + SEND_BATCH_LIMIT);
        await queue.sendBatch(chunk.map((body) => ({ body })));
      }
    },
  );
}

export type PublishEventsDeps = {
  connectionString?: string;
  send?: EventMessageSender;
  limit?: number;
};

/**
 * Publish one page of a company's pending outbox rows to the event queue.
 * Returns how many messages were sent. A failed send throws before any row
 * is marked, so nothing committed is ever lost.
 */
export async function publishPendingEvents(
  orgId: string,
  deps: PublishEventsDeps = {},
): Promise<number> {
  const limit = Math.min(Math.max(deps.limit ?? 100, 1), 100);
  const { messages } = await readPendingOutbox(
    orgId,
    limit,
    deps.connectionString,
  );
  if (messages.length === 0) return 0;
  await (deps.send ?? sendEventMessages)(messages);
  await markOutboxEnqueued(
    orgId,
    messages.map((message) => message.event.eventId),
    deps.connectionString,
  );
  return messages.length;
}

export type EventQueueMessageLike = {
  readonly body: unknown;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};

export type EventQueueBatch = {
  readonly queue: string;
  readonly messages: ReadonlyArray<EventQueueMessageLike>;
};

export type EventConsumerDeps = {
  /** Tests can simulate a removed user; production reads D1. */
  resolveUser?: (orgId: string, userId: string) => Promise<Tenant | null>;
  /** Tests can capture fan-out; production uses the CompanyEvents object. */
  fanOut?: (orgId: string, message: EventQueueMessage) => Promise<void>;
  log?: (line: string) => void;
};

function describeError(error: unknown): string {
  return redactError(error);
}

async function fanOutToCompany(
  orgId: string,
  message: EventQueueMessage,
): Promise<void> {
  await companyEvents({ orgId }).fanOut(message.event, message.position);
}

export async function processEventMessage(
  message: EventQueueMessageLike,
  deps: Required<Pick<EventConsumerDeps, "log">> & EventConsumerDeps = {
    log: (line) => console.error(line),
  },
): Promise<void> {
  const parsed = EventQueueMessageSchema.safeParse(message.body);
  if (!parsed.success) {
    deps.log("events: acked a malformed event message");
    message.ack();
    return;
  }
  const payload = parsed.data;
  const { orgId, userId } = payload.tenant;

  // Authority at run time: the user who caused the event may have been
  // removed or demoted after the order committed. A removed user's event is
  // not delivered; a current member's is.
  const EVENT_ROLES = new Set(["owner", "admin", "member"]);
  let tenant: Tenant | null;
  try {
    tenant = await (deps.resolveUser ?? resolveTenant)(orgId, userId);
  } catch (error) {
    deps.log(
      `events: retry event ${payload.event.eventId} (membership check failed: ${describeError(error)})`,
    );
    message.retry();
    return;
  }
  if (!tenant || tenant.orgId !== orgId || !EVENT_ROLES.has(tenant.role)) {
    deps.log(
      `events: dropped event ${payload.event.eventId}; the user no longer has access to the company`,
    );
    message.ack();
    return;
  }

  try {
    const fanOut = deps.fanOut ?? fanOutToCompany;
    await fanOut(orgId, payload);
  } catch (error) {
    deps.log(
      `events: retry event ${payload.event.eventId} (fan-out failed: ${describeError(error)})`,
    );
    message.retry();
    return;
  }
  message.ack();
}

/** The Worker's queue() entry point for the events queue and its DLQ. */
export async function handleEventsQueueBatch(
  batch: EventQueueBatch,
  deps: EventConsumerDeps = {},
): Promise<void> {
  const log = deps.log ?? ((line: string) => console.error(line));
  const withLog = { ...deps, log };
  if (batch.queue === EVENTS_DLQ) {
    for (const message of batch.messages) {
      const parsed = EventQueueMessageSchema.safeParse(message.body);
      log(
        `events: acked dead-letter message${parsed.success ? ` for ${parsed.data.event.eventId}` : ""}`,
      );
      message.ack();
    }
    return;
  }
  if (batch.queue !== EVENTS_QUEUE) {
    log(`events: acked messages from unknown queue "${batch.queue}"`);
    for (const message of batch.messages) message.ack();
    return;
  }
  for (const message of batch.messages) {
    await processEventMessage(message, withLog);
  }
}
