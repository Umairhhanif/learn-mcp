import type { Client } from "pg";
import { forTenant } from "./tenant-db";

// One background CSV import of orders, as stored in the imports table. The
// tool records it before queueing batches so the consumer can always find it.
export type ImportStatus =
  | "processing"
  | "completed"
  | "completed_with_errors"
  | "refused";

export type ImportRecord = {
  importId: string;
  userId: string;
  requestId: string;
  status: ImportStatus;
  rowsTotal: number;
  rowsDone: number;
  rowsFailed: number;
  refusedReason: string | null;
};

type ImportRow = {
  import_id: string;
  user_id: string;
  request_id: string;
  status: ImportStatus;
  rows_total: number;
  rows_done: number;
  rows_failed: number;
  refused_reason: string | null;
};

const IMPORT_COLUMNS = `import_id, user_id, request_id, status,
  rows_total, rows_done, rows_failed, refused_reason`;

function rowToImport(row: ImportRow): ImportRecord {
  return {
    importId: row.import_id,
    userId: row.user_id,
    requestId: row.request_id,
    status: row.status,
    rowsTotal: row.rows_total,
    rowsDone: row.rows_done,
    rowsFailed: row.rows_failed,
    refusedReason: row.refused_reason,
  };
}

// Exported so test/query-review.spec.ts can check every statement names
// org_id even though the policies also enforce it.
export const IMPORT_SQL = {
  get: `SELECT ${IMPORT_COLUMNS} FROM imports
    WHERE org_id = $1 AND import_id = $2`,
  getForUser: `SELECT ${IMPORT_COLUMNS} FROM imports
    WHERE org_id = $1 AND import_id = $2 AND user_id = $3`,
  failureCount: `SELECT count(*)::int AS failure_count FROM import_failures
    WHERE org_id = $1 AND import_id = $2`,
  failuresPage: `SELECT row_number, reason FROM import_failures
    WHERE org_id = $1 AND import_id = $2
    ORDER BY row_number
    LIMIT $3`,
  record: `INSERT INTO imports
    (org_id, import_id, user_id, request_id, rows_total)
    VALUES ($1, $2, $3, $4, $5)
    RETURNING ${IMPORT_COLUMNS}`,
  refuse: `UPDATE imports
    SET status = 'refused', refused_reason = $3, updated_at = now()
    WHERE org_id = $1 AND import_id = $2 AND status = 'processing'
    RETURNING ${IMPORT_COLUMNS}`,
} as const;

export function newImportId(): string {
  return `imp_${crypto.randomUUID()}`;
}

/** Record a new import for this company before its rows are queued. */
export async function recordImport(
  tenant: { orgId: string; userId: string },
  input: { importId: string; requestId: string; rowsTotal: number },
  connectionString?: string,
): Promise<ImportRecord> {
  return forTenant(
    tenant.orgId,
    async (client: Client) => {
      const { rows } = await client.query<ImportRow>(IMPORT_SQL.record, [
        tenant.orgId,
        input.importId,
        tenant.userId,
        input.requestId,
        input.rowsTotal,
      ]);
      return rowToImport(rows[0]!);
    },
    connectionString,
  );
}

/** Read one import inside its company; null if this company has no such id. */
export async function getImport(
  orgId: string,
  importId: string,
  connectionString?: string,
): Promise<ImportRecord | null> {
  return forTenant(
    orgId,
    async (client: Client) => {
      const { rows } = await client.query<ImportRow>(IMPORT_SQL.get, [
        orgId,
        importId,
      ]);
      return rows[0] ? rowToImport(rows[0]) : null;
    },
    connectionString,
  );
}

export type ImportFailureRecord = {
  rowNumber: number;
  reason: string;
};

export type ImportForUser = {
  record: ImportRecord;
  failures: ImportFailureRecord[];
  failureCount: number;
};

/**
 * Read an import started by this user in this company, plus its failure
 * count and the first `failureLimit` failed rows by row number. Returns null
 * when the import is absent, belongs to another company, or was started by
 * another user in the same company.
 */
export async function getImportForUser(
  tenant: { orgId: string; userId: string },
  importId: string,
  failureLimit: number,
  connectionString?: string,
): Promise<ImportForUser | null> {
  return forTenant(
    tenant.orgId,
    async (client: Client) => {
      const { rows } = await client.query<ImportRow>(
        IMPORT_SQL.getForUser,
        [tenant.orgId, importId, tenant.userId],
      );
      const row = rows[0];
      if (!row) return null;

      const count = await client.query<{ failure_count: number }>(
        IMPORT_SQL.failureCount,
        [tenant.orgId, importId],
      );
      const page = await client.query<{ row_number: number; reason: string }>(
        IMPORT_SQL.failuresPage,
        [tenant.orgId, importId, failureLimit],
      );
      return {
        record: rowToImport(row),
        failureCount: count.rows[0]?.failure_count ?? 0,
        failures: page.rows.map((failure) => ({
          rowNumber: failure.row_number,
          reason: failure.reason,
        })),
      };
    },
    connectionString,
  );
}

/**
 * Stop a processing import with a reason, so it never sits in processing
 * forever. Returns false when the import was already finished (or absent).
 */
export async function refuseImport(
  orgId: string,
  importId: string,
  reason: string,
  connectionString?: string,
): Promise<boolean> {
  return forTenant(
    orgId,
    async (client: Client) => {
      const { rowCount } = await client.query(IMPORT_SQL.refuse, [
        orgId,
        importId,
        reason,
      ]);
      return (rowCount ?? 0) > 0;
    },
    connectionString,
  );
}
