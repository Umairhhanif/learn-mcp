import { defineConfig } from "drizzle-kit";

// Turns the Better Auth schema in src/db/schema.ts into SQL migrations that
// cf applies to D1:
//   npx drizzle-kit generate
//   npx cf d1 migrations apply 63483364-166a-48d2-aafb-e92c3be5f13d --local
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./migrations",
});
