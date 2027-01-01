import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  getImportForUser,
  newImportId,
  recordImport,
  refuseImport,
} from "./db/imports";
import { withSpan } from "./observability";
import { redactError } from "./redact";
import { tenantEnvelope, type Tenant, type TenantEnvelope } from "./tenant";

// Limits are deliberately small: the CSV travels as text through the model's
// context, so a huge file must be split into smaller imports instead. Each
// field is capped too, which keeps every queue message well under the 128 KB
// message limit even with 50 rows and multi-byte characters.
export const MAX_CSV_BYTES = 256 * 1024;
export const MAX_IMPORT_ROWS = 5_000;
export const ROWS_PER_BATCH = 50;
export const MAX_FIELD_CHARS = 128;
// One Queue.sendBatch call accepts at most 100 messages. At 50 rows each,
// 5,000 rows make exactly 100 messages.
const SEND_BATCH_LIMIT = 100;

export const IMPORT_COLUMNS = [
  "order_date",
  "customer_id",
  "product_id",
  "quantity",
] as const;

export const BulkImportOrdersInputSchema = z
  .object({
    csv: z
      .string()
      .min(1)
      .max(
        MAX_CSV_BYTES,
        "CSV text is longer than 256 KB (262,144 characters). Split the file into smaller files.",
      )
      .describe(
        "CSV text with header order_date,customer_id,product_id,quantity (any column order; one order per row). At most 5,000 data rows and 256 KB.",
      ),
  })
  .strict();
export type BulkImportOrdersInput = z.infer<typeof BulkImportOrdersInputSchema>;

export const BulkImportOrdersOutputSchema = z.object({
  importId: z
    .string()
    .describe("Import id to check later with get_import_status"),
  rowsQueued: z.number().int().nonnegative(),
  batchesQueued: z.number().int().nonnegative(),
});
export type BulkImportOrdersOutput = z.infer<
  typeof BulkImportOrdersOutputSchema
>;

// How many failed rows get_import_status lists before it summarizes the rest.
export const IMPORT_FAILURES_SHOWN = 20;

export const GetImportStatusInputSchema = z
  .object({
    importId: z
      .string()
      .trim()
      .min(1, "importId is required.")
      .max(128, "importId is too long.")
      .describe("The import ID returned by bulk_import_orders"),
  })
  .strict();
export type GetImportStatusInput = z.infer<typeof GetImportStatusInputSchema>;

export const ImportFailureSchema = z.object({
  rowNumber: z
    .number()
    .int()
    .min(1)
    .describe("Spreadsheet row number, counting the header as row 1"),
  reason: z.string(),
});

export const GetImportStatusOutputSchema = z.object({
  importId: z.string(),
  status: z.enum([
    "processing",
    "completed",
    "completed_with_errors",
    "refused",
  ]),
  finished: z.boolean(),
  rowsTotal: z.number().int().nonnegative(),
  rowsDone: z.number().int().nonnegative(),
  rowsFailed: z.number().int().nonnegative(),
  refusedReason: z.string().nullable(),
  failures: z
    .array(ImportFailureSchema)
    .describe("First 20 failed rows, ordered by row number"),
  failureCount: z.number().int().nonnegative(),
  failuresTruncated: z.boolean(),
});
export type GetImportStatusOutput = z.infer<
  typeof GetImportStatusOutputSchema
>;

/**
 * Status of one import started by the signed-in user in this company. Another
 * user's import (even in the same company) is returned as null, as is an
 * import from another company.
 */
export async function getImportStatus(
  tenant: Pick<Tenant, "orgId" | "userId">,
  importId: string,
  options: { connectionString?: string } = {},
): Promise<GetImportStatusOutput | null> {
  const found = await getImportForUser(
    tenant,
    importId,
    IMPORT_FAILURES_SHOWN,
    options.connectionString,
  );
  if (!found) return null;
  const { record } = found;
  return {
    importId: record.importId,
    status: record.status,
    finished: record.status !== "processing",
    rowsTotal: record.rowsTotal,
    rowsDone: record.rowsDone,
    rowsFailed: record.rowsFailed,
    refusedReason: record.refusedReason,
    failures: found.failures,
    failureCount: found.failureCount,
    failuresTruncated: found.failureCount > found.failures.length,
  };
}

// One CSV data row. Values stay raw strings here: the consumer validates
// them and reports failures per row, because a bad row must not fail a whole
// batch (or the whole import).
export const ImportRowSchema = z
  .object({
    rowNumber: z
      .number()
      .int()
      .min(2)
      .describe("Spreadsheet row number, counting the header as row 1"),
    orderDate: z.string(),
    customerId: z.string(),
    productId: z.string(),
    quantity: z.string(),
  })
  .strict();
export type ImportRow = z.infer<typeof ImportRowSchema>;

// What one queue message carries. The tenant envelope is set from the
// verified token when the tool runs; the CSV never supplies a company.
export const ImportBatchMessageSchema = z
  .object({
    tenant: z
      .object({
        orgId: z.string().min(1),
        userId: z.string().min(1),
        requestId: z.string().min(1),
      })
      .strict(),
    importId: z.string().min(1),
    batchNumber: z.number().int().min(0),
    rows: z.array(ImportRowSchema).min(1).max(ROWS_PER_BATCH),
  })
  .strict();
export type ImportBatchMessage = z.infer<typeof ImportBatchMessageSchema>;

/** A CSV problem the model or user can fix by changing the input. */
export class ImportInputError extends Error {}

export function parseCsvLine(line: string, rowNumber: number): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let index = 0; index < line.length; index++) {
    const character = line[index]!;
    if (inQuotes) {
      if (character === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index++;
        } else {
          inQuotes = false;
        }
      } else {
        current += character;
      }
    } else if (character === '"' && current === "") {
      inQuotes = true;
    } else if (character === ",") {
      fields.push(current);
      current = "";
    } else {
      current += character;
    }
  }

  if (inQuotes) {
    throw new ImportInputError(
      `Row ${rowNumber}: a quoted value is not closed. Check the quotes in that row.`,
    );
  }
  fields.push(current);
  return fields;
}

/**
 * Check the CSV size, header and shape, and return its data rows with their
 * spreadsheet row numbers. Bad values inside a row are kept for the consumer
 * to validate and report; structural problems are refused before queueing.
 */
export function parseImportCsv(csv: string): ImportRow[] {
  const bytes = new TextEncoder().encode(csv).length;
  if (bytes > MAX_CSV_BYTES) {
    throw new ImportInputError(
      `The CSV is ${bytes} bytes; the limit is 256 KB (262,144 bytes). Split it into smaller files and import them one at a time.`,
    );
  }

  const text = csv.replace(/^\uFEFF/, "");
  if (!text.trim()) {
    throw new ImportInputError("The CSV is empty. Add a header and at least one order row.");
  }

  const lines = text.split(/\r?\n/);
  let headerIndex: Record<(typeof IMPORT_COLUMNS)[number], number> | null =
    null;
  const rows: ImportRow[] = [];

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]!;
    if (line.trim() === "") continue;
    const rowNumber = lineIndex + 1;

    if (!headerIndex) {
      const header = parseCsvLine(line, rowNumber).map((field) =>
        field.trim().toLowerCase(),
      );
      const expected = IMPORT_COLUMNS.join(",");
      const unique = new Set(header);
      const valid =
        header.length === IMPORT_COLUMNS.length &&
        unique.size === header.length &&
        IMPORT_COLUMNS.every((column) => unique.has(column));
      if (!valid) {
        throw new ImportInputError(
          `The CSV header must have exactly these columns, in any order: ${expected}. Found: ${header.join(",") || "(empty)"}.`,
        );
      }
      headerIndex = Object.fromEntries(
        IMPORT_COLUMNS.map((column) => [column, header.indexOf(column)]),
      ) as Record<(typeof IMPORT_COLUMNS)[number], number>;
      continue;
    }

    const fields = parseCsvLine(line, rowNumber).map((field) => field.trim());
    if (fields.length !== IMPORT_COLUMNS.length) {
      throw new ImportInputError(
        `Row ${rowNumber}: expected ${IMPORT_COLUMNS.length} columns (${IMPORT_COLUMNS.join(",")}), got ${fields.length}.`,
      );
    }
    for (const column of IMPORT_COLUMNS) {
      if ((fields[headerIndex[column]] ?? "").length > MAX_FIELD_CHARS) {
        throw new ImportInputError(
          `Row ${rowNumber}: ${column} is longer than ${MAX_FIELD_CHARS} characters.`,
        );
      }
    }
    rows.push({
      rowNumber,
      orderDate: fields[headerIndex.order_date]!,
      customerId: fields[headerIndex.customer_id]!,
      productId: fields[headerIndex.product_id]!,
      quantity: fields[headerIndex.quantity]!,
    });
  }

  if (!headerIndex) {
    throw new ImportInputError(
      `The CSV has no header. Start it with: ${IMPORT_COLUMNS.join(",")}.`,
    );
  }
  if (rows.length === 0) {
    throw new ImportInputError(
      "The CSV has a header but no order rows. Add at least one row.",
    );
  }
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new ImportInputError(
      `The CSV has ${rows.length} data rows; the limit is 5,000. Split it into smaller files and import them one at a time.`,
    );
  }
  return rows;
}

export function toImportBatches(rows: ImportRow[]): ImportRow[][] {
  const batches: ImportRow[][] = [];
  for (let start = 0; start < rows.length; start += ROWS_PER_BATCH) {
    batches.push(rows.slice(start, start + ROWS_PER_BATCH));
  }
  return batches;
}

export type ImportBatchSender = (
  messages: ImportBatchMessage[],
) => Promise<void>;

/** Default sender: the ORDER_IMPORTS producer binding in cloudflare.config.ts. */
export async function sendImportBatches(
  messages: ImportBatchMessage[],
): Promise<void> {
  return withSpan(
    "queue.send order-imports",
    {
      "messaging.system": "cloudflare-queues",
      "messaging.destination.name": "learn-mcp-step-17-order-imports",
      "messaging.batch.message_count": messages.length,
    },
    async () => {
      const queue = env.ORDER_IMPORTS as
        | Queue<ImportBatchMessage>
        | undefined;
      if (!queue) {
        throw new Error("ORDER_IMPORTS queue binding is not configured");
      }
      for (let start = 0; start < messages.length; start += SEND_BATCH_LIMIT) {
        const chunk = messages.slice(start, start + SEND_BATCH_LIMIT);
        await queue.sendBatch(chunk.map((body) => ({ body })));
      }
    },
  );
}

/**
 * Validate the CSV, record the import, then hand its rows to the queue in
 * batches of 50. Returns as soon as the messages are queued; the Worker's
 * queue consumer does the inserts in the background.
 */
export async function bulkImportOrders(
  tenant: Pick<Tenant, "orgId" | "userId">,
  csv: string,
  options: {
    requestId?: string;
    connectionString?: string;
    sendBatches?: ImportBatchSender;
  } = {},
): Promise<BulkImportOrdersOutput> {
  const rows = parseImportCsv(csv);
  const requestId = options.requestId ?? crypto.randomUUID();
  const importId = newImportId();
  const envelope: TenantEnvelope = tenantEnvelope(tenant, requestId);
  const messages: ImportBatchMessage[] = toImportBatches(rows).map(
    (batchRows, batchNumber) => ({
      tenant: envelope,
      importId,
      batchNumber,
      rows: batchRows,
    }),
  );

  // Record the import first: the consumer looks it up by id inside the
  // message's company, and refuses rows for an import that is not there.
  await recordImport(
    tenant,
    { importId, requestId, rowsTotal: rows.length },
    options.connectionString,
  );

  try {
    const send = options.sendBatches ?? sendImportBatches;
    await send(messages);
  } catch (error) {
    const detail = redactError(error);
    const reason = `Could not queue the import rows: ${detail}`.slice(0, 500);
    // Never leave the import stuck in processing when nothing can consume it.
    await refuseImport(
      tenant.orgId,
      importId,
      reason,
      options.connectionString,
    ).catch(() => undefined);
    console.error(`Could not queue import ${importId}: ${detail}`);
    throw error;
  }

  return {
    importId,
    rowsQueued: rows.length,
    batchesQueued: messages.length,
  };
}
