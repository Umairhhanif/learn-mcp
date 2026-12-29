import { Client } from "pg";

// Register (or change) one company's routing row in the tenants catalog.
//   npm run db:tenant -- --org <companyId> --tier enterprise --binding HYPERDRIVE_ENTERPRISE
// Run as the owner: the catalog has row-level security forced, so the script
// sets the company first, exactly as the Worker does per transaction.
function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const orgId = argument("--org")?.trim();
const tier = argument("--tier") ?? "shared";
const binding = argument("--binding") ?? "HYPERDRIVE";
if (!orgId) throw new Error("Pass --org <yourCompanyId>");
if (tier !== "shared" && tier !== "enterprise")
  throw new Error("--tier must be shared or enterprise");
if (tier === "enterprise" && binding === "HYPERDRIVE")
  throw new Error("An enterprise company needs its own binding, not HYPERDRIVE");

const connectionString =
  process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is not set");

const client = new Client({ connectionString });
client.on("error", (error) => console.error("Postgres client error", error.message));

try {
  await client.connect();
  await client.query("BEGIN");
  // A dedicated connection, so a session setting is safe here; the Worker
  // sets the company per transaction instead.
  await client.query("SELECT set_config('app.tenant_id', $1, false)", [orgId]);
  await client.query(
    `INSERT INTO tenants (org_id, tier, database_binding)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id) DO UPDATE
       SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding`,
    [orgId, tier, binding],
  );
  await client.query("COMMIT");
  console.log(`${orgId}: tier ${tier}, binding ${binding}`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => undefined);
  throw error;
} finally {
  await client.end().catch(() => undefined);
}
