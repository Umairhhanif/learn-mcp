import { defineConfig } from "drizzle-kit";

// Turns the Better Auth schema in src/db/schema.ts into SQL migrations that
// cf applies to D1:
//   npx drizzle-kit generate
//   npx cf d1 migrations apply b54a4079-a51f-4ca6-aaf2-95b48097e631 --local
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./migrations",
});
