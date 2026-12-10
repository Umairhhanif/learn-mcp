import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime, using this Worker's
// wrangler.jsonc for its entry point and bindings.
export default defineConfig({
  // The first auth request in a test file initializes Better Auth and its
  // signing keys, which can take several seconds in the Workers runtime.
  test: { testTimeout: 30_000 },
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Test-only values: never the deployed secret or URL.
          BETTER_AUTH_URL: "https://worker.example.com",
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-real",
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
