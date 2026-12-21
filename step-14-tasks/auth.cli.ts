import { betterAuth } from "better-auth";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./src/db/schema";
import { authPlugins } from "./src/auth-plugins";

// Used only by Better Auth's CLI to generate the D1 schema:
//   npx auth generate --config auth.cli.ts --adapter drizzle --dialect sqlite
//
// It never runs in the Worker. The CLI reads the plugin list to decide which
// tables to generate; it does not query a database, so the placeholder D1
// binding below is never used. Keep the values local and fake.
export const auth = betterAuth({
  baseURL: "http://localhost:8787",
  secret: "schema-generation-only-not-a-real-secret",
  database: drizzleAdapter(drizzle(undefined as unknown as D1Database, { schema }), {
    provider: "sqlite",
    schema,
  }),
  plugins: authPlugins({ resource: "http://localhost:8787/mcp" }),
});
