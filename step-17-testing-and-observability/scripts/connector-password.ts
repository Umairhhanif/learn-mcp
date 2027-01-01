import { Client } from "pg";

// Sets the connector role's password on the branch you are connected to.
// The password never enters a committed file: run
//   npm run db:connector-password
// with CONNECTOR_PASSWORD in your git-ignored .dev.vars.
const password = process.env.CONNECTOR_PASSWORD;
if (!password) throw new Error("CONNECTOR_PASSWORD is not set (see .dev.vars)");

const connectionString =
  process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is not set");

const client = new Client({ connectionString });
client.on("error", (error) => console.error("Postgres client error", error));

try {
  await client.connect();
  // %L quotes the value; the ALTER is then run as its own statement.
  const { rows } = await client.query<{ sql: string }>(
    "SELECT format('ALTER ROLE sales_connector WITH PASSWORD %L', $1::text) AS sql",
    [password],
  );
  await client.query(rows[0]!.sql);
  console.log("sales_connector password updated on this branch.");
} finally {
  await client.end().catch(() => undefined);
}
