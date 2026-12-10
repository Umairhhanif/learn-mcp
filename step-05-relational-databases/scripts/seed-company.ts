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

const client = new Client({ connectionString });
client.on("error", (error) => console.error("Postgres client error", error));

try {
  await client.connect();
  await client.query("BEGIN");

  await client.query(
    `INSERT INTO customers
       (org_id,customer_id,customer_name,customer_email,customer_city)
     SELECT $1,customer_id,customer_name,customer_email,customer_city
     FROM customers WHERE org_id='org_demo'
     ON CONFLICT (org_id,customer_id) DO NOTHING`,
    [targetOrg],
  );
  await client.query(
    `INSERT INTO categories (org_id,category_id,category_name)
     SELECT $1,category_id,category_name FROM categories WHERE org_id='org_demo'
     ON CONFLICT (org_id,category_id) DO NOTHING`,
    [targetOrg],
  );
  await client.query(
    `INSERT INTO products
       (org_id,product_id,product_name,category_id,unit_price)
     SELECT $1,product_id,product_name,category_id,unit_price
     FROM products WHERE org_id='org_demo'
     ON CONFLICT (org_id,product_id) DO NOTHING`,
    [targetOrg],
  );
  await client.query(
    `INSERT INTO orders (org_id,order_id,customer_id,order_date)
     SELECT $1,order_id,customer_id,order_date FROM orders
     WHERE org_id='org_demo'
     ON CONFLICT (org_id,order_id) DO NOTHING`,
    [targetOrg],
  );
  await client.query(
    `INSERT INTO order_items
       (org_id,order_id,product_id,quantity,unit_price)
     SELECT $1,order_id,product_id,quantity,unit_price FROM order_items
     WHERE org_id='org_demo'
     ON CONFLICT (org_id,order_id,product_id) DO NOTHING`,
    [targetOrg],
  );

  await client.query("COMMIT");
  console.log(`Copied org_demo sales data into ${targetOrg}; re-runs skip existing keys.`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => undefined);
  throw error;
} finally {
  await client.end().catch(() => undefined);
}
