import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { migrate } from "./migrate-lib.ts";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const migrationDir = join(projectRoot, "db", "migrations");
// Migrations need a direct (unpooled) connection: the runner's advisory lock
// is session-level state, which Neon's pooled endpoint (PgBouncer transaction
// mode) cannot guarantee. The Worker uses pooled DATABASE_URL for queries.
const connectionString =
  process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!connectionString)
  throw new Error("DATABASE_URL_UNPOOLED (or DATABASE_URL) is not set");

const client = new Client({ connectionString });
client.on("error", (error) => console.error("Postgres client error", error));

try {
  await client.connect();
  const result = await migrate(client, migrationDir);
  for (const name of result.applied) console.log(`applied ${name}`);
  for (const name of result.skipped) console.log(`skipped ${name}`);
  console.log(
    `${result.applied.length} applied, ${result.skipped.length} already applied.`,
  );
} finally {
  await client.end().catch(() => undefined);
}
