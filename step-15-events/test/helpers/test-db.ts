import { randomBytes } from "node:crypto";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { migrateSql, type MigrationFile } from "../../scripts/migrate-lib.ts";

export type TestDatabase = {
  client: Client;
  connectionString: string;
  drop(): Promise<void>;
};

// Test-only: the scratch database's own dedicated connection, so a session
// setting dies with it. The Worker never does this: it sets the company inside
// a transaction, because a pooled connection outlives one request.
export async function setTenant(client: Client, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, false)", [orgId]);
}

function client(connectionString: string): Client {
  const value = new Client({ connectionString });
  value.on("error", (error) => console.error("Test Postgres error", error));
  return value;
}

/** Create a uniquely named scratch database; no shared database is touched. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const base =
    process.env.TEST_DATABASE_URL ??
    (env as Env & { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL;
  if (!base) throw new Error("TEST_DATABASE_URL is required for Postgres tests");

  const source = new URL(base);
  const name = `learn_mcp_test_${Date.now()}_${randomBytes(4).toString("hex")}`;
  // Create scratch databases from the database in TEST_DATABASE_URL itself.
  // (A standard Postgres server has a `postgres` database, Neon does not.)
  const adminUrl = new URL(source);
  const admin = client(adminUrl.toString());
  await admin.connect();
  try {
    // `name` contains only lowercase letters, digits and underscores generated
    // above. It is not accepted from a tool or user input.
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }

  const testUrl = new URL(source);
  testUrl.pathname = `/${name}`;
  const connectionString = testUrl.toString();
  const testClient = client(connectionString);
  await testClient.connect();
  const migrations =
    (env as Env & { TEST_SQL_MIGRATIONS?: MigrationFile[] })
      .TEST_SQL_MIGRATIONS ?? [];
  if (migrations.length === 0) throw new Error("No SQL migrations injected");
  await migrateSql(testClient, migrations);

  return {
    client: testClient,
    connectionString,
    async drop() {
      await testClient.end().catch(() => undefined);
      const dropAdmin = client(adminUrl.toString());
      await dropAdmin.connect();
      try {
        await dropAdmin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      } finally {
        await dropAdmin.end();
      }
    },
  };
}
