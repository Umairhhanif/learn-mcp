import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

async function readSqlMigrations() {
  const directory = join(process.cwd(), "db", "migrations");
  const names = (await readdir(directory))
    .filter((name) => name.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));
  return Promise.all(
    names.map(async (name) => ({
      name,
      sql: await readFile(join(directory, name), "utf8"),
    })),
  );
}

// Runs the tests inside the Workers runtime, using this Worker's
// cloudflare.config.ts for its entry point and bindings.
export default defineConfig({
  // The first auth request in a test file initializes Better Auth and its
  // signing keys, which can take several seconds in the Workers runtime.
  // Postgres hooks create a scratch database and run every migration on a
  // cold Neon compute, which takes far longer than the 10s hook default.
  // Each test file creates its own scratch Postgres database. Running files
  // one at a time keeps the number of simultaneous Neon connections small,
  // which avoids intermittent dropped connections on free-plan computes.
  test: { testTimeout: 30_000, hookTimeout: 180_000, fileParallelism: false },
  plugins: [
    cloudflareTest(async () => ({
      config: true,
      // Never reach the real Workers AI (or another remote binding) from a
      // test: EMBEDDINGS=test selects the deterministic stand-in below.
      remoteBindings: false,
      miniflare: {
        bindings: {
          // Test-only values: never the deployed secret or URL.
          BETTER_AUTH_URL: "https://worker.example.com",
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-real",
          HMAC_SECRET: "test-only-hmac-secret-not-used-anywhere-real",
          EMBEDDINGS: "test",
          ...(process.env.TEST_DATABASE_URL
            ? { TEST_DATABASE_URL: process.env.TEST_DATABASE_URL }
            : {}),
          TEST_SQL_MIGRATIONS: await readSqlMigrations(),
          // D1 migrations, applied by the tests that need the auth tables.
          TEST_MIGRATIONS: await readD1Migrations({
            projectPath: ".",
            migrationsDir: "migrations",
          }),
        },
      },
    })),
  ],
});
