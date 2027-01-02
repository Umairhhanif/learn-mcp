import { defineConfig } from "drizzle-kit";

// Turns the Better Auth schema in src/db/schema.ts into SQL migrations that
// cf applies to D1:
//   npx drizzle-kit generate
//   npx cf d1 migrations apply 6c589bd4-8d05-4ee0-b7f9-20249cc051af --local
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./migrations",
});
