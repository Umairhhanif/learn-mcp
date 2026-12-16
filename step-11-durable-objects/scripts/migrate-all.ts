import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { migrate } from "./migrate-lib.ts";

// Apply every pending migration to every tenant database in one run, so the
// shared tables and each enterprise database never drift apart. Connection
// strings come from the environment (never printed), with the owner role:
//   npm run db:migrate:all        (reads .dev.vars)
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const migrationDir = join(projectRoot, "db", "migrations");

const targets = [
  {
    name: "shared",
    url: process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL,
  },
  {
    name: "enterprise",
    url:
      process.env.ENTERPRISE_DATABASE_URL_UNPOOLED ??
      process.env.ENTERPRISE_DATABASE_URL,
  },
];

let failed = false;
for (const target of targets) {
  if (!target.url) {
    console.log(`skip ${target.name}: no connection string in .dev.vars`);
    continue;
  }
  const client = new Client({ connectionString: target.url });
  client.on("error", (error) =>
    console.error(`${target.name} Postgres client error`, error.message),
  );
  try {
    await client.connect();
    const result = await migrate(client, migrationDir);
    console.log(
      `${target.name}: ${result.applied.length} applied, ${result.skipped.length} already applied.`,
    );
  } catch (error) {
    failed = true;
    console.error(
      `${target.name}: migration failed (${error instanceof Error ? error.message : "unknown error"})`,
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (failed) process.exitCode = 1;
