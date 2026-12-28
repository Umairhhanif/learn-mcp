import { Client } from "pg";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const orgId = argument("--org") ?? argument("--org-id");
if (!orgId || !orgId.trim()) throw new Error("Pass --org <yourCompanyId>");
if (orgId === "org_demo") throw new Error("Choose your company, not org_demo");
const targetOrg = orgId.trim();

const connectionString =
  process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is not set");

// org_demo's prices are in dollar-sized units (Tea 4.25). Companies copied
// from it keep their books in PKR, so copy prices at 280 PKR per demo unit.
const PKR_PER_DEMO_UNIT = 280;

function toTargetCurrency(column: string, value: unknown): unknown {
  if (column !== "unit_price" || value === null || value === undefined) {
    return value;
  }
  const price = Number(value);
  if (!Number.isFinite(price)) return value;
  return (Math.round(price * PKR_PER_DEMO_UNIT * 100) / 100).toFixed(2);
}

const client = new Client({ connectionString });
client.on("error", (error) => console.error("Postgres client error", error));

// This script has one dedicated direct connection, so a session setting dies
// with it. A pooled Worker connection would not: it must set the company per
// transaction instead.
async function setTenant(value: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, false)", [value]);
}

// Row-level security is forced on the owner too, so the copy is two phases:
// read the demo rows while the demo company is set, then insert them while the
// target company is set. One statement cannot satisfy both policies.
const TABLES = [
  {
    name: "customers",
    columns: ["customer_id", "customer_name", "customer_email", "customer_city"],
    key: "(org_id,customer_id)",
  },
  {
    name: "categories",
    columns: ["category_id", "category_name"],
    key: "(org_id,category_id)",
  },
  {
    name: "products",
    columns: ["product_id", "product_name", "category_id", "unit_price", "description"],
    key: "(org_id,product_id)",
  },
  {
    name: "orders",
    columns: ["order_id", "customer_id", "order_date"],
    key: "(org_id,order_id)",
  },
  {
    name: "order_items",
    columns: ["order_id", "product_id", "quantity", "unit_price"],
    key: "(org_id,order_id,product_id)",
  },
] as const;

try {
  await client.connect();
  await client.query("BEGIN");

  for (const table of TABLES) {
    await setTenant("org_demo");
    const rows = (
      await client.query<Record<string, unknown>>(
        `SELECT ${table.columns.join(",")} FROM ${table.name} WHERE org_id='org_demo'`,
      )
    ).rows;
    if (rows.length === 0) continue;

    await setTenant(targetOrg);
    const placeholders = [
      "$1",
      ...table.columns.map((_, index) => `$${index + 2}`),
    ].join(",");
    for (const row of rows) {
      await client.query(
        `INSERT INTO ${table.name} (org_id,${table.columns.join(",")})
         VALUES (${placeholders})
         ON CONFLICT ${table.key} DO NOTHING`,
        [
          targetOrg,
          ...table.columns.map((column) =>
            toTargetCurrency(column, row[column]),
          ),
        ],
      );
    }
    console.log(`${rows.length} row(s) from ${table.name}`);
  }

  await client.query("COMMIT");
  console.log(`Copied org_demo sales data into ${targetOrg}; re-runs skip existing keys.`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => undefined);
  throw error;
} finally {
  await client.end().catch(() => undefined);
}
