import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  listOutboxPage,
  startOutboxCursor,
} from "./db/outbox";
import {
  EVENT_DEFINITION_BY_NAME,
  EventNameSchema,
  EventSubscriptionArgumentsSchema,
  decodeEventCursor,
  encodeEventCursor,
  listEventDefinitions,
} from "./events";
import { companyEvents, isValidWebhookSecret } from "./event-subscriptions";
import type { Tenant } from "./tenant";
import { enforceWriteRateLimit } from "./user-state";
import { validateWebhookUrl as defaultValidateWebhookUrl, WebhookUrlError } from "./webhook-url";

// Events extension (io.modelcontextprotocol/events, Beta). The SDK has no
// Events runtime yet, so the extension is advertised in capabilities and its
// methods are registered as custom request handlers, like the Tasks extension
// in tasks.ts.
//
// Delivery implemented here:
//   - poll: events/poll reads the company's outbox after the client cursor,
//     so it needs no server-side subscription state.
//   - webhook: events/subscribe validates and stores the callback URL in the
//     company's CompanyEvents object; the queue consumer fans events out.
//   - push: events/stream is not available on this stateless transport yet,
//     so the handler tells a push-only client to use poll or webhook.
//
// Every method works only inside the verified tenant from the request token;
// no param names a company or user.

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const NEXT_POLL_MS = 30_000;
const MAX_REPLAY_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;

const ListEventsParamsSchema = z
  .object({ cursor: z.string().max(500).optional() })
  .strict()
  .default({});

const PollEventParamsSchema = z.object({
  name: EventNameSchema,
  arguments: EventSubscriptionArgumentsSchema.optional().default({}),
  cursor: z.string().max(700).nullable().default(null),
  maxAgeMs: z.number().int().min(0).max(MAX_REPLAY_AGE_MS).optional(),
  maxEvents: z.number().int().min(1).max(100).optional(),
}).strict();

const SubscribeEventParamsSchema = z.object({
  name: EventNameSchema,
  arguments: EventSubscriptionArgumentsSchema.optional().default({}),
  delivery: z
    .object({
      mode: z.literal("webhook"),
      url: z.string().trim().min(1).max(2048),
      secret: z.string().min(1).max(200),
    })
    .strict(),
  cursor: z.string().max(700).nullable().default(null),
  maxAgeMs: z.number().int().min(0).max(MAX_REPLAY_AGE_MS).optional(),
  ttlMs: z.number().int().min(0).max(MAX_TTL_MS).nullable().optional(),
}).strict();

const UnsubscribeEventParamsSchema = z.object({
  name: EventNameSchema,
  arguments: EventSubscriptionArgumentsSchema.optional().default({}),
  delivery: z.object({ url: z.string().trim().min(1).max(2048) }).strict(),
}).strict();

const StreamEventsParamsSchema = z.object({
  name: EventNameSchema,
  arguments: EventSubscriptionArgumentsSchema.optional().default({}),
  cursor: z.string().max(700).nullable().optional(),
  maxAgeMs: z.number().int().min(0).max(MAX_REPLAY_AGE_MS).optional(),
  heartbeatMs: z.number().int().min(1000).max(120_000).optional(),
}).strict();

function invalidParams(message: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, message);
}

function validCursor(cursor: string | null): { at: string; id: string } | null {
  if (cursor === null) return null;
  const decoded = decodeEventCursor(cursor);
  if (!decoded) throw invalidParams("Invalid cursor.");
  return decoded;
}

export type EventsExtensionDeps = {
  /** Tests inject URL validation instead of real DNS; production resolves. */
  validateWebhookUrl?: (url: string) => Promise<URL>;
  connectionString?: string;
};

export function attachEvents(
  server: McpServer,
  tenant: Tenant,
  deps: EventsExtensionDeps = {},
): void {
  const low = server.server;
  low.registerCapabilities({
    extensions: { [EVENTS_EXTENSION_ID]: {} },
  });

  low.setRequestHandler(
    "events/list",
    { params: ListEventsParamsSchema },
    async () => ({
      resultType: "complete" as const,
      events: listEventDefinitions(),
    }),
  );

  low.setRequestHandler(
    "events/poll",
    { params: PollEventParamsSchema },
    async (params) => {
      const definition = EVENT_DEFINITION_BY_NAME.get(params.name);
      if (!definition) throw invalidParams("Unknown event name.");
      // Arguments are validated against the definition's schema even though
      // both current events take none.
      const args = definition.inputSchema.safeParse(params.arguments);
      if (!args.success) throw invalidParams("Invalid subscription arguments.");

      const cursor = validCursor(params.cursor);
      if (!cursor) {
        const start = await startOutboxCursor(
          tenant.orgId,
          deps.connectionString,
        );
        return {
          resultType: "complete" as const,
          events: [],
          cursor: encodeEventCursor(start),
          truncated: false,
          hasMore: false,
          nextPollMs: NEXT_POLL_MS,
        };
      }

      const floor =
        params.maxAgeMs === undefined
          ? undefined
          : new Date(Date.now() - params.maxAgeMs).toISOString();
      const truncated = Boolean(floor && floor > cursor.at);
      const page = await listOutboxPage(tenant.orgId, {
        eventName: params.name,
        after: cursor,
        floor,
        limit: params.maxEvents ?? 50,
        connectionString: deps.connectionString,
      });
      const last = page.items.at(-1);
      const next =
        last?.position ??
        (floor && floor > cursor.at ? { at: floor, id: "" } : cursor);
      return {
        resultType: "complete" as const,
        events: page.items.map((item) => item.event),
        cursor: encodeEventCursor(next),
        truncated,
        hasMore: page.hasMore,
        nextPollMs: page.hasMore ? 0 : NEXT_POLL_MS,
      };
    },
  );

  low.setRequestHandler(
    "events/subscribe",
    { params: SubscribeEventParamsSchema },
    async (params) => {
      // Counted before URL validation: DNS checks are the expensive part and
      // must not be free to repeat. Subscribe is a write (CompanyEvents DO).
      await enforceWriteRateLimit(tenant);
      const definition = EVENT_DEFINITION_BY_NAME.get(params.name);
      if (!definition) throw invalidParams("Unknown event name.");
      if (!definition.inputSchema.safeParse(params.arguments).success) {
        throw invalidParams("Invalid subscription arguments.");
      }
      if (!isValidWebhookSecret(params.delivery.secret)) {
        throw invalidParams(
          "delivery.secret must be a Standard Webhooks secret: whsec_ followed by base64 of 24 to 64 random bytes.",
        );
      }
      // Validate the URL and its DNS addresses before storing it, and the
      // CompanyEvents object checks it again before every delivery.
      const validate = deps.validateWebhookUrl ?? defaultValidateWebhookUrl;
      try {
        await validate(params.delivery.url);
      } catch (error) {
        if (error instanceof WebhookUrlError) {
          throw invalidParams(error.message);
        }
        throw error;
      }

      const cursor = validCursor(params.cursor);
      const start =
        cursor ??
        (await startOutboxCursor(tenant.orgId, deps.connectionString));
      const stored = await companyEvents(tenant).subscribe({
        userId: tenant.userId,
        eventName: params.name,
        url: params.delivery.url,
        secret: params.delivery.secret,
        ttlMs: params.ttlMs,
      });
      return {
        resultType: "complete" as const,
        id: stored.id,
        refreshBefore: stored.refreshBefore,
        cursor: encodeEventCursor(start),
        truncated: false,
      };
    },
  );

  low.setRequestHandler(
    "events/unsubscribe",
    { params: UnsubscribeEventParamsSchema },
    async (params) => {
      await enforceWriteRateLimit(tenant);
      await companyEvents(tenant).unsubscribe({
        userId: tenant.userId,
        eventName: params.name,
        url: params.delivery.url,
      });
      return { resultType: "complete" as const };
    },
  );

  low.setRequestHandler(
    "events/stream",
    { params: StreamEventsParamsSchema },
    async () => {
      // Push needs a long-lived response stream, which this stateless
      // transport does not serve for custom methods yet. Poll and webhook
      // cover the same events for clients that support them.
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        "Push delivery is not available; use events/poll or events/subscribe (webhook).",
      );
    },
  );
}
