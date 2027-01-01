import type { Client } from "./db/pg";
import { getImport, refuseImport } from "./db/imports";
import { forTenant } from "./db/tenant-db";
import {
  ImportBatchMessageSchema,
  type ImportBatchMessage,
  type ImportRow,
} from "./order-imports";
import { redactError } from "./redact";
import { resolveTenant, type Tenant } from "./tenant";

// These names match cloudflare.config.ts. Both queues are consumed by this
// Worker: the order-imports queue writes rows, and the dead-letter queue
// records rows that ran out of retries so no import stays in processing.
export const ORDER_IMPORTS_QUEUE = "learn-mcp-step-17-order-imports";
export const ORDER_IMPORTS_DLQ = "learn-mcp-step-17-order-imports-dlq";

// The roles Better Auth's organization plugin gives company members. The
// import tool is open to every member, like create_order, so all three may
// import; a removed user resolves to no tenant at all.
const IMPORT_ROLES = new Set(["owner", "admin", "member"]);

export function mayImportOrders(role: string): boolean {
  return IMPORT_ROLES.has(role);
}

// A message is retried when the failure could clear (a database connection
// dropped or Neon was asleep). Permanent problems (bad message shape, a row
// that fails validation, an unknown customer, or a user who lost access) are
// recorded or refused and acknowledged, because retrying cannot fix them.
const DLQ_REASON =
  "Could not be saved after repeated retries. Check the database and try importing this row again.";

/** Deterministic order id for one CSV row, so a retried message cannot duplicate it. */
export function importRowOrderId(importId: string, rowNumber: number): string {
  return `${importId}-r${rowNumber}`;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  if (Number(value.slice(0, 4)) < 1000) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

export type ValidImportRow = {
  rowNumber: number;
  orderDate: string;
  customerId: string;
  productId: string;
  quantity: number;
};

export type RowValidation =
  | { ok: true; row: ValidImportRow }
  | { ok: false; reason: string };

// Values are checked before any SQL runs. Reasons say what is wrong without
// repeating arbitrary imported text back into logs or tool results.
export function validateImportRow(row: ImportRow): RowValidation {
  if (!isCalendarDate(row.orderDate)) {
    return {
      ok: false,
      reason: "order_date is not a valid date in YYYY-MM-DD format.",
    };
  }
  if (row.customerId.length === 0 || row.customerId.length > 64) {
    return { ok: false, reason: "customer_id must be 1 to 64 characters." };
  }
  if (row.productId.length === 0 || row.productId.length > 64) {
    return { ok: false, reason: "product_id must be 1 to 64 characters." };
  }
  if (!/^\d+$/.test(row.quantity)) {
    return {
      ok: false,
      reason: "quantity must be a whole number from 1 to 10000.",
    };
  }
  const quantity = Number(row.quantity);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10_000) {
    return {
      ok: false,
      reason: "quantity must be a whole number from 1 to 10000.",
    };
  }
  return {
    ok: true,
    row: {
      rowNumber: row.rowNumber,
      orderDate: row.orderDate,
      customerId: row.customerId,
      productId: row.productId,
      quantity,
    },
  };
}

class RowFailureError extends Error {}

type LockedImportRow = {
  user_id: string;
  request_id: string;
  status: string;
};

// Exported so test/query-review.spec.ts can check every statement names
// org_id even though the policies also enforce it.
export const CONSUMER_SQL = {
  lockImport: `SELECT user_id, request_id, status
    FROM imports
    WHERE org_id = $1 AND import_id = $2
    FOR UPDATE`,
  rowStatus: `SELECT
      EXISTS(SELECT 1 FROM orders WHERE org_id = $1 AND order_id = $2) AS already_done,
      EXISTS(SELECT 1 FROM customers WHERE org_id = $1 AND customer_id = $3) AS customer_ok,
      EXISTS(SELECT 1 FROM products WHERE org_id = $1 AND product_id = $4) AS product_ok`,
  alreadySaved: `SELECT 1 FROM orders WHERE org_id = $1 AND order_id = $2`,
  insertOrder: `INSERT INTO orders (org_id, order_id, customer_id, order_date)
    VALUES ($1, $2, $3, $4::date)
    ON CONFLICT (org_id, order_id) DO NOTHING
    RETURNING order_id`,
  insertLine: `INSERT INTO order_items
      (org_id, order_id, product_id, quantity, unit_price)
    SELECT $1, $2, product_id, $4, unit_price
    FROM products
    WHERE org_id = $1 AND product_id = $3`,
  insertFailure: `INSERT INTO import_failures
      (org_id, import_id, row_number, reason, order_id)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (org_id, import_id, row_number) DO NOTHING
    RETURNING row_number`,
  // Counters move only by rows actually written in this transaction, so a
  // duplicate delivery finds existing orders/failures and adds zero.
  finalize: `UPDATE imports
    SET rows_done = rows_done + $3,
        rows_failed = rows_failed + $4,
        status = CASE
          WHEN rows_done + $3 + rows_failed + $4 >= rows_total THEN
            CASE WHEN rows_failed + $4 > 0 THEN 'completed_with_errors' ELSE 'completed' END
          ELSE 'processing'
        END,
        updated_at = now()
    WHERE org_id = $1 AND import_id = $2 AND status = 'processing'
    RETURNING import_id, status, rows_total, rows_done, rows_failed`,
} as const;

export type ImportQueueMessage = {
  readonly body: unknown;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};

export type ImportQueueBatch = {
  readonly queue: string;
  readonly messages: ReadonlyArray<ImportQueueMessage>;
};

export type ImportConsumerDeps = {
  /** Tests point this at a scratch database; production uses Hyperdrive. */
  connectionString?: string;
  /** Tests can simulate a membership change; production reads D1. */
  resolveUser?: (orgId: string, userId: string) => Promise<Tenant | null>;
  /** Tests collect logs; production writes to the Worker's logs. */
  log?: (line: string) => void;
};

function describeError(error: unknown): string {
  return redactError(error);
}

async function recordFailure(
  client: Client,
  orgId: string,
  importId: string,
  rowNumber: number,
  reason: string,
): Promise<boolean> {
  const inserted = await client.query(CONSUMER_SQL.insertFailure, [
    orgId,
    importId,
    rowNumber,
    reason,
    null,
  ]);
  return (inserted.rowCount ?? 0) > 0;
}

type BatchOutcome = "processed" | "missing" | "mismatch" | "finished";

async function writeImportBatch(
  orgId: string,
  payload: ImportBatchMessage,
  connectionString?: string,
): Promise<BatchOutcome> {
  return forTenant(
    orgId,
    async (client) => {
      // Lock the import row so two messages for the same import run one after
      // the other, and a refusal by one is seen by the next.
      const locked = await client.query<LockedImportRow>(
        CONSUMER_SQL.lockImport,
        [orgId, payload.importId],
      );
      const current = locked.rows[0];
      if (!current) return "missing";
      if (
        current.user_id !== payload.tenant.userId ||
        current.request_id !== payload.tenant.requestId
      ) {
        return "mismatch";
      }
      if (current.status !== "processing") return "finished";

      let newDone = 0;
      let newFailed = 0;

      for (const importRow of payload.rows) {
        const checked = validateImportRow(importRow);
        if (!checked.ok) {
          if (
            await recordFailure(
              client,
              orgId,
              payload.importId,
              importRow.rowNumber,
              checked.reason,
            )
          ) {
            newFailed++;
          }
          continue;
        }

        const valid = checked.row;
        const orderId = importRowOrderId(payload.importId, valid.rowNumber);
        const status = await client.query<{
          already_done: boolean;
          customer_ok: boolean;
          product_ok: boolean;
        }>(CONSUMER_SQL.rowStatus, [
          orgId,
          orderId,
          valid.customerId,
          valid.productId,
        ]);
        const facts = status.rows[0]!;
        // A previously saved row (duplicate delivery) changes nothing: the
        // order and the row counter were already committed.
        if (facts.already_done) continue;

        if (!facts.customer_ok || !facts.product_ok) {
          const reason =
            !facts.customer_ok && !facts.product_ok
              ? "customer_id and product_id do not exist in this company."
              : !facts.customer_ok
                ? "customer_id does not exist in this company."
                : "product_id does not exist in this company.";
          if (
            await recordFailure(
              client,
              orgId,
              payload.importId,
              valid.rowNumber,
              reason,
            )
          ) {
            newFailed++;
          }
          continue;
        }

        // A row's order header and line commit together or not at all. A bad
        // row rolls back only its savepoint, leaving the rest of the batch.
        await client.query("SAVEPOINT import_row");
        try {
          const inserted = await client.query(CONSUMER_SQL.insertOrder, [
            orgId,
            orderId,
            valid.customerId,
            valid.orderDate,
          ]);
          if ((inserted.rowCount ?? 0) === 0) {
            await client.query("RELEASE SAVEPOINT import_row");
            continue;
          }
          const line = await client.query(CONSUMER_SQL.insertLine, [
            orgId,
            orderId,
            valid.productId,
            valid.quantity,
          ]);
          if ((line.rowCount ?? 0) === 0) {
            throw new RowFailureError(
              "product_id does not exist in this company.",
            );
          }
          await client.query("RELEASE SAVEPOINT import_row");
          newDone++;
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT import_row");
          await client.query("RELEASE SAVEPOINT import_row");
          if (error instanceof RowFailureError) {
            if (
              await recordFailure(
                client,
                orgId,
                payload.importId,
                valid.rowNumber,
                error.message,
              )
            ) {
              newFailed++;
            }
          } else {
            throw error;
          }
        }
      }

      await client.query(CONSUMER_SQL.finalize, [
        orgId,
        payload.importId,
        newDone,
        newFailed,
      ]);
      return "processed";
    },
    connectionString,
  );
}

async function markDeadLetterBatch(
  orgId: string,
  payload: ImportBatchMessage,
  connectionString?: string,
): Promise<BatchOutcome> {
  return forTenant(
    orgId,
    async (client) => {
      const locked = await client.query<LockedImportRow>(
        CONSUMER_SQL.lockImport,
        [orgId, payload.importId],
      );
      const current = locked.rows[0];
      if (!current) return "missing";
      if (
        current.user_id !== payload.tenant.userId ||
        current.request_id !== payload.tenant.requestId
      ) {
        return "mismatch";
      }
      if (current.status !== "processing") return "finished";

      let newFailed = 0;
      for (const importRow of payload.rows) {
        // A row that was saved by an earlier delivery is not a failure.
        const saved = await client.query(CONSUMER_SQL.alreadySaved, [
          orgId,
          importRowOrderId(payload.importId, importRow.rowNumber),
        ]);
        if ((saved.rowCount ?? 0) > 0) continue;
        if (
          await recordFailure(
            client,
            orgId,
            payload.importId,
            importRow.rowNumber,
            DLQ_REASON,
          )
        ) {
          newFailed++;
        }
      }

      await client.query(CONSUMER_SQL.finalize, [
        orgId,
        payload.importId,
        0,
        newFailed,
      ]);
      return "processed";
    },
    connectionString,
  );
}

async function processImportMessage(
  message: ImportQueueMessage,
  deps: Required<Pick<ImportConsumerDeps, "log">> & ImportConsumerDeps,
): Promise<void> {
  const parsed = ImportBatchMessageSchema.safeParse(message.body);
  if (!parsed.success) {
    // No company or import id can be trusted from this body, and retrying a
    // malformed message can never succeed: ack it and log one bounded line.
    deps.log("order-imports: acked a malformed queue message");
    message.ack();
    return;
  }
  const payload = parsed.data;
  const { orgId, userId, requestId } = payload.tenant;

  let record;
  try {
    record = await getImport(orgId, payload.importId, deps.connectionString);
  } catch (error) {
    deps.log(
      `order-imports: retry import ${payload.importId} (lookup failed: ${describeError(error)})`,
    );
    message.retry();
    return;
  }
  if (!record) {
    deps.log(
      `order-imports: acked a message for unknown import ${payload.importId}`,
    );
    message.ack();
    return;
  }
  if (record.userId !== userId || record.requestId !== requestId) {
    deps.log(
      `order-imports: acked a message with a mismatched envelope for import ${payload.importId}`,
    );
    message.ack();
    return;
  }
  if (record.status !== "processing") {
    message.ack();
    return;
  }

  // Background work can start long after the request. Membership and role
  // come from D1 right now, not from the message or the original token.
  const resolveUser = deps.resolveUser ?? resolveTenant;
  let tenant: Tenant | null;
  try {
    tenant = await resolveUser(orgId, userId);
  } catch (error) {
    deps.log(
      `order-imports: retry import ${payload.importId} (membership check failed: ${describeError(error)})`,
    );
    message.retry();
    return;
  }
  if (!tenant || !mayImportOrders(tenant.role)) {
    const reason = !tenant
      ? "The user who started the import is no longer a member of this company."
      : "The user's current role may not import orders.";
    try {
      await refuseImport(orgId, payload.importId, reason, deps.connectionString);
    } catch (error) {
      deps.log(
        `order-imports: retry import ${payload.importId} (could not record refusal: ${describeError(error)})`,
      );
      message.retry();
      return;
    }
    deps.log(`order-imports: refused import ${payload.importId}: ${reason}`);
    message.ack();
    return;
  }

  try {
    const outcome = await writeImportBatch(
      orgId,
      payload,
      deps.connectionString,
    );
    if (outcome !== "processed") {
      deps.log(
        `order-imports: acked message for import ${payload.importId} (${outcome})`,
      );
    }
  } catch (error) {
    deps.log(
      `order-imports: retry import ${payload.importId} batch ${payload.batchNumber} (${describeError(error)})`,
    );
    message.retry();
    return;
  }
  message.ack();
}

async function processDeadLetterMessage(
  message: ImportQueueMessage,
  deps: Required<Pick<ImportConsumerDeps, "log">> & ImportConsumerDeps,
): Promise<void> {
  const parsed = ImportBatchMessageSchema.safeParse(message.body);
  if (!parsed.success) {
    deps.log("order-imports: acked a malformed dead-letter message");
    message.ack();
    return;
  }
  const payload = parsed.data;
  const { orgId, userId, requestId } = payload.tenant;

  let record;
  try {
    record = await getImport(orgId, payload.importId, deps.connectionString);
  } catch (error) {
    deps.log(
      `order-imports: retry dead-letter import ${payload.importId} (lookup failed: ${describeError(error)})`,
    );
    message.retry();
    return;
  }
  if (!record) {
    deps.log(
      `order-imports: acked dead-letter message for unknown import ${payload.importId}`,
    );
    message.ack();
    return;
  }
  if (record.userId !== userId || record.requestId !== requestId) {
    deps.log(
      `order-imports: acked dead-letter message with a mismatched envelope for import ${payload.importId}`,
    );
    message.ack();
    return;
  }
  if (record.status !== "processing") {
    message.ack();
    return;
  }

  // Even marking rows as failed is a write for this user, so the same runtime
  // authority check applies as in the main consumer.
  const resolveUser = deps.resolveUser ?? resolveTenant;
  let tenant: Tenant | null;
  try {
    tenant = await resolveUser(orgId, userId);
  } catch (error) {
    deps.log(
      `order-imports: retry dead-letter import ${payload.importId} (membership check failed: ${describeError(error)})`,
    );
    message.retry();
    return;
  }
  if (!tenant || !mayImportOrders(tenant.role)) {
    const reason = !tenant
      ? "The user who started the import is no longer a member of this company."
      : "The user's current role may not import orders.";
    try {
      await refuseImport(orgId, payload.importId, reason, deps.connectionString);
    } catch (error) {
      deps.log(
        `order-imports: retry dead-letter import ${payload.importId} (could not record refusal: ${describeError(error)})`,
      );
      message.retry();
      return;
    }
    deps.log(
      `order-imports: refused import ${payload.importId} from a dead-letter message: ${reason}`,
    );
    message.ack();
    return;
  }

  try {
    const outcome = await markDeadLetterBatch(
      orgId,
      payload,
      deps.connectionString,
    );
    if (outcome !== "processed") {
      deps.log(
        `order-imports: acked dead-letter message for import ${payload.importId} (${outcome})`,
      );
    }
  } catch (error) {
    deps.log(
      `order-imports: retry dead-letter import ${payload.importId} batch ${payload.batchNumber} (${describeError(error)})`,
    );
    message.retry();
    return;
  }
  message.ack();
}

/** The Worker's `queue()` entry point: route each batch to its consumer. */
export async function handleQueueBatch(
  batch: ImportQueueBatch,
  deps: ImportConsumerDeps = {},
): Promise<void> {
  const log = deps.log ?? ((line: string) => console.error(line));
  const withLog = { ...deps, log };
  if (batch.queue === ORDER_IMPORTS_DLQ) {
    for (const message of batch.messages) {
      await processDeadLetterMessage(message, withLog);
    }
    return;
  }
  if (batch.queue !== ORDER_IMPORTS_QUEUE) {
    log(`order-imports: acked messages from unknown queue "${batch.queue}"`);
    for (const message of batch.messages) message.ack();
    return;
  }
  for (const message of batch.messages) {
    await processImportMessage(message, withLog);
  }
}
