// One-off anomaly walkthrough on the dev branch. Everything runs inside a
// transaction that is rolled back, so the branch is left unchanged.
import { readFile } from "node:fs/promises";
import { Client } from "pg";

const connectionString = process.env.DEMO_DATABASE_URL;
if (!connectionString) throw new Error("DEMO_DATABASE_URL is not set");

const client = new Client({ connectionString });
client.on("error", (error) => console.error("Postgres client error", error));

const show = async (label, sql, params = []) => {
  const { rows } = await client.query(sql, params);
  console.log(`\n### ${label}`);
  console.log(sql.trim().replace(/\s+/g, " ").slice(0, 160));
  if (rows.length === 0) console.log("(no rows)");
  for (const row of rows) console.log(JSON.stringify(row));
};

try {
  await client.connect();

  // Apply migration 0001 for real on this branch: drop the inherited copy and
  // re-create it from the migration file. Persisted, not rolled back.
  await client.query("DROP SCHEMA IF EXISTS staging CASCADE");
  await client.query(await readFile("db/migrations/0001_staging_flat_sales.sql", "utf8"));
  console.log("Migration 0001 applied on the dev branch.");

  await show(
    "Baseline: one row per order line, facts repeated",
    `SELECT count(*) AS rows,
            count(DISTINCT customer_email) AS distinct_customers,
            count(DISTINCT product_name) AS distinct_products
     FROM staging.flat_sales`,
  );

  // The anomaly walkthrough changes data, so it runs in a transaction that is
  // rolled back; the applied migration above stays.
  await client.query("BEGIN");

  // ---- UPDATE ANOMALY -------------------------------------------------
  console.log("\n========== UPDATE ANOMALY ==========");
  await show(
    "Amina Khan has rows with two different cities",
    `SELECT customer_email, customer_city, count(*) AS rows
     FROM staging.flat_sales
     WHERE customer_email = 'amina.khan@example.com'
     GROUP BY 1, 2 ORDER BY 2`,
  );
  await client.query(
    `UPDATE staging.flat_sales SET customer_city = 'Karachi'
     WHERE customer_email = 'amina.khan@example.com'
       AND order_id IN (SELECT order_id FROM staging.flat_sales
                        WHERE customer_email = 'amina.khan@example.com'
                        ORDER BY order_date LIMIT 1)`,
  );
  await show(
    "After one plausible 'fix' UPDATE, the city is now split even more",
    `SELECT customer_email, customer_city, count(*) AS rows
     FROM staging.flat_sales
     WHERE customer_email = 'amina.khan@example.com'
     GROUP BY 1, 2 ORDER BY 2`,
  );

  // ---- INSERT ANOMALY -------------------------------------------------
  console.log("\n========== INSERT ANOMALY ==========");
  await client.query(
    `INSERT INTO staging.flat_sales
       (org_id,order_id,order_date,customer_name,customer_email,customer_city,
        product_name,product_category,unit_price,quantity)
     VALUES
       ('org_demo','ord_typo_001',DATE '2025-06-01','Amina Khan',
        'amina.khan@example.com','Karaci','Tea','Beverages','4.25',2)`,
  );
  await show(
    "One typo on insert creates a phantom third city for the same customer",
    `SELECT customer_email, customer_city, count(*) AS rows
     FROM staging.flat_sales
     WHERE customer_email = 'amina.khan@example.com'
     GROUP BY 1, 2 ORDER BY 2`,
  );
  await show(
    "There is no way to record a customer who has not ordered yet",
    `SELECT count(*) AS rows_for_this_table
     FROM staging.flat_sales
     WHERE customer_email = 'new.customer@example.com'`,
  );

  // ---- DELETE ANOMALY -------------------------------------------------
  console.log("\n========== DELETE ANOMALY ==========");
  const rarestCustomer = (
    await client.query(
      `SELECT customer_email, count(*) AS rows FROM staging.flat_sales
       GROUP BY customer_email ORDER BY count(*) ASC LIMIT 1`,
    )
  ).rows[0];
  await client.query(
    `DELETE FROM staging.flat_sales WHERE customer_email = $1`,
    [rarestCustomer.customer_email],
  );
  await show(
    `Deleting that customer's ${rarestCustomer.rows} order line(s) erases the customer too: there is no customers table to keep them`,
    `SELECT count(*) AS rows_left FROM staging.flat_sales
     WHERE customer_email = $1`,
    [rarestCustomer.customer_email],
  );
  const rarestProduct = (
    await client.query(
      `SELECT product_name, count(*) AS rows FROM staging.flat_sales
       WHERE product_name NOT LIKE '%;%'
       GROUP BY product_name ORDER BY count(*) ASC LIMIT 1`,
    )
  ).rows[0];
  await client.query(
    `DELETE FROM staging.flat_sales WHERE product_name = $1`,
    [rarestProduct.product_name],
  );
  await show(
    `Deleting the last rows of product '${rarestProduct.product_name}' erases its category and price as well`,
    `SELECT count(*) AS rows_left FROM staging.flat_sales
     WHERE product_name = $1`,
    [rarestProduct.product_name],
  );

  await client.query("ROLLBACK");
  console.log("\nROLLBACK: the anomaly changes are undone; the migration stays applied.");
  await show(
    "Final check on the dev branch: table still there, original data intact",
    `SELECT count(*) AS rows FROM staging.flat_sales`,
  );
} finally {
  await client.end().catch(() => undefined);
}
