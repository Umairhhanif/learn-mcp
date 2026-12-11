import type { Client } from "pg";
import { databaseUrl, withClient } from "./pg";

// The one way a tool touches business data. It opens a client, sets the
// company for this transaction only, runs the work and commits. The company
// always comes from the verified token, never from tool input.
export async function forTenant<T>(
  orgId: string,
  run: (client: Client) => Promise<T>,
  connectionString = databaseUrl(),
): Promise<T> {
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
  }, connectionString);
}
