import type { Client } from "pg";
import type {
  EventQueueMessage,
  OutboxPosition,
} from "../event-queue";
import {
  EVENT_DEFINITION_BY_NAME,
  EventNameSchema,
  type EventName,
  type EventOccurrence,
} from "../events";
import type { TenantEnvelope } from "../tenant";
import { forTenant } from "./tenant-db";

// The transactional outbox. Each row is written in the same Neon transaction
// as the business change that caused the event, and is published to the event
// queue only after that transaction commits. enqueued_at stays NULL until the
// queue has accepted the message, so a failed send is retried from the table
// instead of being lost.
//
// The primary key (org_id, event_id) deduplicates emission as well as
// delivery: an event ID is inserted once per company, even if two transactions
// race (for example two orders that both cross the same monthly threshold).

export const OUTBOX_SQL = {
  insert: `INSERT INTO event_outbox
      (org_id, event_id, event_name, payload, tenant_user_id, request_id)
    VALUES ($1, $2, $3, $4::jsonb, $5, $6)
    ON CONFLICT (org_id, event_id) DO NOTHING
    RETURNING event_id`,
  pending: `SELECT event_id, event_name, payload,
      to_char(occurred_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
      tenant_user_id, request_id
    FROM event_outbox
    WHERE org_id = $1 AND enqueued_at IS NULL
    ORDER BY occurred_at, event_id
    LIMIT $2`,
  markEnqueued: `UPDATE event_outbox
    SET enqueued_at = now()
    WHERE org_id = $1 AND event_id = ANY($2::text[]) AND enqueued_at IS NULL`,
  pendingCount: `SELECT count(*)::integer AS pending
    FROM event_outbox
    WHERE org_id = $1 AND enqueued_at IS NULL`,
  latest: `SELECT
      to_char(occurred_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
      event_id AS id
    FROM event_outbox
    WHERE org_id = $1
    ORDER BY occurred_at DESC, event_id DESC
    LIMIT 1`,
  byCursor: `SELECT event_id, event_name, payload,
      to_char(occurred_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
      tenant_user_id, request_id
    FROM event_outbox
    WHERE org_id = $1
      AND event_name = $2
      AND ($3::timestamptz IS NULL OR
        (occurred_at, event_id) > ($3::timestamptz, $4::text))
    ORDER BY occurred_at, event_id
    LIMIT $5`,
  recent: `SELECT event_id, event_name, payload,
      to_char(occurred_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
      tenant_user_id, request_id
    FROM event_outbox
    WHERE org_id = $1
      AND ($2::text IS NULL OR event_name = $2)
    ORDER BY occurred_at DESC, event_id DESC
    LIMIT $3`,
} as const;

export type OutboxRow = {
  event_id: string;
  event_name: string;
  payload: unknown;
  occurred_at: string;
  tenant_user_id: string;
  request_id: string;
};

export type InsertOutboxEvent = {
  orgId: string;
  eventId: string;
  eventName: EventName;
  payload: unknown;
  tenant: Pick<TenantEnvelope, "userId" | "requestId">;
};

/**
 * Insert one event into the outbox using an already-open tenant transaction.
 * Callers must use the same client (and transaction) as the business write,
 * so a rollback removes the event too. Returns false when the event ID
 * already exists for this company (for example a repeated threshold event).
 */
export async function insertOutboxEvent(
  client: Client,
  event: InsertOutboxEvent,
): Promise<boolean> {
  const definition = EVENT_DEFINITION_BY_NAME.get(event.eventName);
  if (!definition) throw new Error(`Unknown event "${event.eventName}"`);
  // Reject a malformed payload before it can be committed to the outbox.
  definition.payloadSchema.parse(event.payload);
  if (!event.tenant.userId.trim() || !event.tenant.requestId.trim()) {
    throw new Error("Every outbox event needs a tenant envelope");
  }
  const result = await client.query(OUTBOX_SQL.insert, [
    event.orgId,
    event.eventId,
    event.eventName,
    JSON.stringify(event.payload),
    event.tenant.userId,
    event.tenant.requestId,
  ]);
  return (result.rowCount ?? 0) > 0;
}

function rowToEvent(row: OutboxRow): EventOccurrence {
  const name = EventNameSchema.parse(row.event_name);
  const definition = EVENT_DEFINITION_BY_NAME.get(name);
  if (!definition) throw new Error(`Unknown event "${name}"`);
  const data = definition.payloadSchema.parse(row.payload);
  return {
    eventId: row.event_id,
    name,
    timestamp: new Date(row.occurred_at).toISOString(),
    data,
  } as EventOccurrence;
}

function rowToMessage(
  orgId: string,
  row: OutboxRow,
): EventQueueMessage {
  const event = rowToEvent(row);
  const tenant: TenantEnvelope = {
    orgId,
    userId: row.tenant_user_id,
    requestId: row.request_id,
  };
  return {
    event,
    tenant,
    position: { at: row.occurred_at, id: row.event_id },
  };
}

/** Pending outbox messages for one company, in the order they happened. */
export async function readPendingOutbox(
  orgId: string,
  limit = 100,
  connectionString?: string,
): Promise<{ rows: OutboxRow[]; messages: EventQueueMessage[] }> {
  const safeLimit = Math.min(Math.max(limit, 1), 100);
  return forTenant(
    orgId,
    async (client) => {
      const result = await client.query<OutboxRow>(OUTBOX_SQL.pending, [
        orgId,
        safeLimit,
      ]);
      return {
        rows: result.rows,
        messages: result.rows.map((row) => rowToMessage(orgId, row)),
      };
    },
    connectionString,
  );
}

/** Mark rows as accepted by the queue. Safe to call again if a worker dies. */
export async function markOutboxEnqueued(
  orgId: string,
  eventIds: string[],
  connectionString?: string,
): Promise<void> {
  if (eventIds.length === 0) return;
  await forTenant(
    orgId,
    async (client) => {
      await client.query(OUTBOX_SQL.markEnqueued, [orgId, eventIds]);
    },
    connectionString,
  );
}

export async function countPendingOutbox(
  orgId: string,
  connectionString?: string,
): Promise<number> {
  return forTenant(
    orgId,
    async (client) => {
      const result = await client.query<{ pending: number }>(
        OUTBOX_SQL.pendingCount,
        [orgId],
      );
      return result.rows[0]?.pending ?? 0;
    },
    connectionString,
  );
}

/**
 * Where a null poll cursor starts: after the latest event already in this
 * company's outbox, or at the database clock when there are none yet.
 */
export async function startOutboxCursor(
  orgId: string,
  connectionString?: string,
): Promise<OutboxPosition> {
  return forTenant(
    orgId,
    async (client) => {
      const latest = await client.query<OutboxPosition>(OUTBOX_SQL.latest, [
        orgId,
      ]);
      if (latest.rows[0]) return latest.rows[0];
      // No org filter is needed: this only reads the database clock, not data.
      const now = await client.query<{ at: string }>(
        `SELECT to_char(now() AT TIME ZONE 'UTC',
           'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
      );
      return { at: now.rows[0]!.at, id: "" };
    },
    connectionString,
  );
}

export type OutboxPageItem = {
  event: EventOccurrence;
  position: OutboxPosition;
};

/**
 * One page of events for a company after a cursor, optionally cut off at a
 * maximum age. Read with one extra row to report hasMore without another
 * query.
 */
export async function listOutboxPage(
  orgId: string,
  options: {
    eventName: EventName;
    after?: OutboxPosition;
    floor?: string;
    limit?: number;
    connectionString?: string;
  },
): Promise<{ items: OutboxPageItem[]; hasMore: boolean }> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
  // A maxAgeMs floor moves the replay point forward; it can never move it
  // backwards. The caller reports truncated when the floor is past its cursor.
  let after = options.after;
  if (options.floor && (!after || options.floor > after.at)) {
    after = { at: options.floor, id: "" };
  }
  return forTenant(
    orgId,
    async (client) => {
      const result = await client.query<OutboxRow>(OUTBOX_SQL.byCursor, [
        orgId,
        options.eventName,
        after?.at ?? null,
        after?.id ?? null,
        limit + 1,
      ]);
      const hasMore = result.rows.length > limit;
      const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
      return {
        items: rows.map((row) => ({
          event: rowToEvent(row),
          position: { at: row.occurred_at, id: row.event_id },
        })),
        hasMore,
      };
    },
    options.connectionString,
  );
}

/** Most recent occurrences, newest first, for the fallback tool. */
export async function listRecentOutboxEvents(
  orgId: string,
  options: {
    eventName?: EventName;
    limit?: number;
    connectionString?: string;
  } = {},
): Promise<EventOccurrence[]> {
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  return forTenant(
    orgId,
    async (client) => {
      const result = await client.query<OutboxRow>(OUTBOX_SQL.recent, [
        orgId,
        options.eventName ?? null,
        limit,
      ]);
      return result.rows.map(rowToEvent);
    },
    options.connectionString,
  );
}
