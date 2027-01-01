import type { Client } from "pg";
import { withSpan } from "../observability";
import { databaseUrl, withClient } from "./pg";
import { tenantDatabase } from "./tenant-router";

// The one way a tool touches business data. It asks the tenant router which
// database this company uses (shared or its own), opens a client, sets the
// company for this transaction only, runs the work and commits. The company
// always comes from the verified token, never from tool input, and the tool
// never learns which tier it was routed to.
export async function forTenant<T>(
  orgId: string,
  run: (client: Client) => Promise<T>,
  connectionString?: string,
): Promise<T> {
  // The outer span covers routing, the catalog lookup and the transaction;
  // each short-lived client underneath has its own db.client child span.
  return withSpan("db.tenant_transaction", { "db.system": "postgres" }, async () => {
    const target =
      connectionString ?? (await tenantDatabase(orgId)).connectionString;
    return withClient(async (client) => {
      await client.query("BEGIN");
      try {
        // set_config(..., true) is transaction-local. Neon's pooler is PgBouncer
        // in transaction mode, where a session-level SET would be inherited by
        // the next request on that connection (book lesson 19.9).
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [
          orgId,
        ]);
        const result = await run(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    }, target);
  });
}
