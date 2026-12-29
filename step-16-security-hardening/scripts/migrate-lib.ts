import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "pg";

export type MigrationResult = { applied: string[]; skipped: string[] };
export type MigrationFile = { name: string; sql: string };

const TABLE = "schema_migrations";
const LOCK = [5, 2026] as const;

/** Apply ordered in-memory SQL migrations; safe for Node or Workers tests. */
export async function migrateSql(
  client: Client,
  migrations: MigrationFile[],
): Promise<MigrationResult> {
  await client.query("SELECT pg_advisory_lock($1::integer, $2::integer)", [
    ...LOCK,
  ]);

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${TABLE} (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const alreadyApplied = new Set(
      (await client.query<{ name: string }>(`SELECT name FROM ${TABLE}`)).rows.map(
        (row) => row.name,
      ),
    );
    const applied: string[] = [];
    const skipped: string[] = [];

    for (const { name, sql } of [...migrations].sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (alreadyApplied.has(name)) {
        skipped.push(name);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(`INSERT INTO ${TABLE} (name) VALUES ($1)`, [name]);
        await client.query("COMMIT");
        applied.push(name);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error(`Migration ${name} failed`, { cause: error });
      }
    }
    return { applied, skipped };
  } finally {
    await client
      .query("SELECT pg_advisory_unlock($1::integer, $2::integer)", [...LOCK])
      .catch(() => undefined);
  }
}

/** Node entry point: read SQL files, then apply them in filename order. */
export async function migrate(
  client: Client,
  migrationDir: string,
): Promise<MigrationResult> {
  const names = (await readdir(migrationDir)).filter((name) =>
    name.endsWith(".sql"),
  );
  const migrations = await Promise.all(
    names.map(async (name) => ({
      name,
      sql: await readFile(join(migrationDir, name), "utf8"),
    })),
  );
  return migrateSql(client, migrations);
}
