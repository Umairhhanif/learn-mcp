import { defineConfig } from "drizzle-kit";

// Turns the Better Auth schema in src/db/schema.ts into SQL migrations that
// Wrangler applies to D1:
//   npx drizzle-kit generate
//   npx wrangler d1 migrations apply learn-mcp-step-05-auth --local
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./migrations",
});
