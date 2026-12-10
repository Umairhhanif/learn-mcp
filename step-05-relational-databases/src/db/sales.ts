import { z } from "zod";
import { withPg } from "./pg";

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "average_order_value",
  "orders_per_month",
  "best_month",
  "repeat_customers",
  "sales_by_city",
  "price_vs_sale_totals",
] as const;

export const BusinessQuestionSchema = z.enum(BUSINESS_QUESTIONS);
export type BusinessQuestion = z.infer<typeof BusinessQuestionSchema>;

export const PeriodSchema = z
  .object({
    from: z.iso.date().describe("First order date to include (inclusive)"),
    to: z.iso.date().describe("Last order date to include (inclusive)"),
  })
  .strict()
  .refine((value) => value.from <= value.to, {
    message: "period.from must not be after period.to",
  });
export type Period = z.infer<typeof PeriodSchema>;

export const SalesRowSchema = z.record(z.string(), z.unknown());
export type SalesRow = z.infer<typeof SalesRowSchema>;

export const AnswerBusinessQuestionInputSchema = z
  .object({
    question: BusinessQuestionSchema.describe(
      "Which fixed business question to run; no SQL is accepted",
    ),
    period: PeriodSchema.optional().describe(
      "Optional inclusive order-date range; omit for all dates",
    ),
  })
  .strict();
export const AnswerBusinessQuestionOutputSchema = z.object({
  question: BusinessQuestionSchema,
  period: PeriodSchema.optional(),
  rows: z.array(SalesRowSchema),
});

export const CompareDesignsInputSchema = z
  .object({
    question: BusinessQuestionSchema,
    period: PeriodSchema.optional(),
  })
  .strict();
export const CompareDesignsOutputSchema = z.object({
  question: BusinessQuestionSchema,
  period: PeriodSchema.optional(),
  matches: z.boolean(),
  flatDesign: z.array(SalesRowSchema),
  normalizedDesign: z.array(SalesRowSchema),
  differences: z.array(
    z.object({
      kind: z.literal("results_differ"),
      message: z.string(),
      flatOnly: z.array(SalesRowSchema),
      normalizedOnly: z.array(SalesRowSchema),
    }),
  ),
});

const SchemaColumnSchema = z.object({
  name: z.string(),
  type: z.string(),
  nullable: z.boolean(),
});
const SchemaKeySchema = z.object({
  name: z.string(),
  kind: z.string(),
  definition: z.string(),
});
const SchemaTableSchema = z.object({
  name: z.string(),
  columns: z.array(SchemaColumnSchema),
  primaryKeys: z.array(SchemaKeySchema),
  foreignKeys: z.array(SchemaKeySchema),
});
export const DescribeSchemaOutputSchema = z.object({
  tables: z.array(SchemaTableSchema),
});

const SALES_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
] as const;

function periodSql(alias: string): string {
  return `AND ($2::date IS NULL OR ${alias}.order_date >= $2::date)
      AND ($3::date IS NULL OR ${alias}.order_date <= $3::date)`;
}
function whereSql(alias: string): string {
  return `WHERE ${alias}.org_id = $1 ${periodSql(alias)}`;
}
function params(orgId: string, period?: Period) {
  return [orgId, period?.from ?? null, period?.to ?? null];
}

/** Only reviewed SQL is exposed; the model picks a name, not query text. */
export const QUESTION_QUERIES: Record<BusinessQuestion, string> = {
  monthly_revenue: `
    SELECT to_char(date_trunc('month',o.order_date),'YYYY-MM') AS month,
      round(sum(oi.quantity * oi.unit_price),2) AS revenue,
      count(DISTINCT o.order_id)::integer AS orders
    FROM orders o
    JOIN order_items oi ON oi.org_id=o.org_id AND oi.order_id=o.order_id
    ${whereSql("o")}
    GROUP BY date_trunc('month',o.order_date)
    ORDER BY date_trunc('month',o.order_date) LIMIT 120`,

  top_products: `
    SELECT p.product_name,c.category_name,
      sum(oi.quantity)::integer AS quantity_sold,
      round(sum(oi.quantity * oi.unit_price),2) AS revenue
    FROM orders o
    JOIN order_items oi ON oi.org_id=o.org_id AND oi.order_id=o.order_id
    JOIN products p ON p.org_id=oi.org_id AND p.product_id=oi.product_id
    JOIN categories c ON c.org_id=p.org_id AND c.category_id=p.category_id
    ${whereSql("o")}
    GROUP BY p.org_id,p.product_id,p.product_name,c.category_name
    ORDER BY revenue DESC,p.product_name LIMIT 10`,

  best_customers: `
    SELECT customer.customer_id,customer.customer_name,customer.customer_email,
      count(DISTINCT o.order_id)::integer AS order_count,
      round(sum(oi.quantity * oi.unit_price),2) AS revenue
    FROM orders o
    JOIN order_items oi ON oi.org_id=o.org_id AND oi.order_id=o.order_id
    JOIN customers customer
      ON customer.org_id=o.org_id AND customer.customer_id=o.customer_id
    ${whereSql("o")}
    GROUP BY customer.org_id,customer.customer_id,customer.customer_name,
      customer.customer_email
    ORDER BY revenue DESC,customer.customer_name LIMIT 10`,

  revenue_by_category: `
    SELECT c.category_name,sum(oi.quantity)::integer AS quantity_sold,
      round(sum(oi.quantity * oi.unit_price),2) AS revenue
    FROM orders o
    JOIN order_items oi ON oi.org_id=o.org_id AND oi.order_id=o.order_id
    JOIN products p ON p.org_id=oi.org_id AND p.product_id=oi.product_id
    JOIN categories c ON c.org_id=p.org_id AND c.category_id=p.category_id
    ${whereSql("o")}
    GROUP BY c.org_id,c.category_id,c.category_name
    ORDER BY revenue DESC,c.category_name LIMIT 50`,

  average_order_value: `
    WITH order_totals AS (
      SELECT o.org_id,o.order_id,sum(oi.quantity * oi.unit_price) AS total
      FROM orders o
      JOIN order_items oi ON oi.org_id=o.org_id AND oi.order_id=o.order_id
      ${whereSql("o")}
      GROUP BY o.org_id,o.order_id
    )
    SELECT round(avg(total),2) AS average_order_value,
      count(*)::integer AS order_count,round(sum(total),2) AS revenue
    FROM order_totals`,

  orders_per_month: `
    SELECT to_char(date_trunc('month',o.order_date),'YYYY-MM') AS month,
      count(DISTINCT o.order_id)::integer AS order_count
    FROM orders o ${whereSql("o")}
    GROUP BY date_trunc('month',o.order_date)
    ORDER BY date_trunc('month',o.order_date) LIMIT 120`,

  best_month: `
    WITH monthly AS (
      SELECT to_char(date_trunc('month',o.order_date),'YYYY-MM') AS month,
        round(sum(oi.quantity * oi.unit_price),2) AS revenue,
        count(DISTINCT o.order_id)::integer AS order_count
      FROM orders o
      JOIN order_items oi ON oi.org_id=o.org_id AND oi.order_id=o.order_id
      ${whereSql("o")}
      GROUP BY date_trunc('month',o.order_date)
    )
    SELECT month,revenue,order_count FROM monthly
    ORDER BY revenue DESC,month LIMIT 1`,

  repeat_customers: `
    SELECT customer.customer_id,customer.customer_name,customer.customer_email,
      count(DISTINCT o.order_id)::integer AS order_count,
      round(sum(oi.quantity * oi.unit_price),2) AS revenue
    FROM orders o
    JOIN order_items oi ON oi.org_id=o.org_id AND oi.order_id=o.order_id
    JOIN customers customer
      ON customer.org_id=o.org_id AND customer.customer_id=o.customer_id
    ${whereSql("o")}
    GROUP BY customer.org_id,customer.customer_id,customer.customer_name,
      customer.customer_email
    HAVING count(DISTINCT o.order_id) > 1
    ORDER BY order_count DESC,customer.customer_name LIMIT 20`,

  sales_by_city: `
    SELECT customer.customer_city AS city,
      count(DISTINCT o.order_id)::integer AS order_count,
      round(sum(oi.quantity * oi.unit_price),2) AS revenue
    FROM orders o
    JOIN order_items oi ON oi.org_id=o.org_id AND oi.order_id=o.order_id
    JOIN customers customer
      ON customer.org_id=o.org_id AND customer.customer_id=o.customer_id
    ${whereSql("o")}
    GROUP BY customer.org_id,customer.customer_city
    ORDER BY revenue DESC,customer.customer_city LIMIT 50`,

  price_vs_sale_totals: `
    SELECT p.product_name,sum(oi.quantity)::integer AS quantity_sold,
      p.unit_price AS catalog_unit_price,
      round(sum(oi.quantity * oi.unit_price),2) AS sale_revenue,
      round(sum(oi.quantity * p.unit_price),2) AS catalog_revenue,
      round(sum(oi.quantity * (oi.unit_price - p.unit_price)),2) AS difference
    FROM orders o
    JOIN order_items oi ON oi.org_id=o.org_id AND oi.order_id=o.order_id
    JOIN products p ON p.org_id=oi.org_id AND p.product_id=oi.product_id
    ${whereSql("o")}
    GROUP BY p.org_id,p.product_id,p.product_name,p.unit_price
    ORDER BY p.product_name LIMIT 50`,
};

const FLAT_QUESTION_QUERIES: Record<BusinessQuestion, string> = {
  monthly_revenue: `
    SELECT to_char(date_trunc('month',f.order_date),'YYYY-MM') AS month,
      round(sum(f.quantity * f.unit_price),2) AS revenue,
      count(DISTINCT f.order_id)::integer AS orders
    FROM staging.flat_sales_1nf f ${whereSql("f")}
    GROUP BY date_trunc('month',f.order_date)
    ORDER BY date_trunc('month',f.order_date) LIMIT 120`,

  top_products: `
    SELECT f.product_name,f.product_category AS category_name,
      sum(f.quantity)::integer AS quantity_sold,
      round(sum(f.quantity * f.unit_price),2) AS revenue
    FROM staging.flat_sales_1nf f ${whereSql("f")}
    GROUP BY f.org_id,f.product_name,f.product_category
    ORDER BY revenue DESC,f.product_name LIMIT 10`,

  best_customers: `
    SELECT 'c' || substr(md5(lower(trim(f.customer_email))),1,16) AS customer_id,
      min(f.customer_name) AS customer_name,f.customer_email,
      count(DISTINCT f.order_id)::integer AS order_count,
      round(sum(f.quantity * f.unit_price),2) AS revenue
    FROM staging.flat_sales_1nf f ${whereSql("f")}
    GROUP BY f.org_id,f.customer_email
    ORDER BY revenue DESC,customer_name LIMIT 10`,

  revenue_by_category: `
    SELECT f.product_category AS category_name,
      sum(f.quantity)::integer AS quantity_sold,
      round(sum(f.quantity * f.unit_price),2) AS revenue
    FROM staging.flat_sales_1nf f ${whereSql("f")}
    GROUP BY f.org_id,f.product_category
    ORDER BY revenue DESC,f.product_category LIMIT 50`,

  average_order_value: `
    WITH order_totals AS (
      SELECT f.org_id,f.order_id,sum(f.quantity * f.unit_price) AS total
      FROM staging.flat_sales_1nf f ${whereSql("f")}
      GROUP BY f.org_id,f.order_id
    )
    SELECT round(avg(total),2) AS average_order_value,
      count(*)::integer AS order_count,round(sum(total),2) AS revenue
    FROM order_totals`,

  orders_per_month: `
    SELECT to_char(date_trunc('month',f.order_date),'YYYY-MM') AS month,
      count(DISTINCT f.order_id)::integer AS order_count
    FROM staging.flat_sales_1nf f ${whereSql("f")}
    GROUP BY date_trunc('month',f.order_date)
    ORDER BY date_trunc('month',f.order_date) LIMIT 120`,

  best_month: `
    WITH monthly AS (
      SELECT to_char(date_trunc('month',f.order_date),'YYYY-MM') AS month,
        round(sum(f.quantity * f.unit_price),2) AS revenue,
        count(DISTINCT f.order_id)::integer AS order_count
      FROM staging.flat_sales_1nf f ${whereSql("f")}
      GROUP BY date_trunc('month',f.order_date)
    )
    SELECT month,revenue,order_count FROM monthly
    ORDER BY revenue DESC,month LIMIT 1`,

  repeat_customers: `
    SELECT 'c' || substr(md5(lower(trim(f.customer_email))),1,16) AS customer_id,
      min(f.customer_name) AS customer_name,f.customer_email,
      count(DISTINCT f.order_id)::integer AS order_count,
      round(sum(f.quantity * f.unit_price),2) AS revenue
    FROM staging.flat_sales_1nf f ${whereSql("f")}
    GROUP BY f.org_id,f.customer_email
    HAVING count(DISTINCT f.order_id) > 1
    ORDER BY order_count DESC,customer_name LIMIT 20`,

  sales_by_city: `
    SELECT f.customer_city AS city,
      count(DISTINCT f.order_id)::integer AS order_count,
      round(sum(f.quantity * f.unit_price),2) AS revenue
    FROM staging.flat_sales_1nf f ${whereSql("f")}
    GROUP BY f.customer_city ORDER BY revenue DESC,f.customer_city LIMIT 50`,

  price_vs_sale_totals: `
    WITH product_prices AS (
      SELECT org_id,product_name,min(unit_price) AS catalog_unit_price
      FROM staging.flat_sales_1nf WHERE org_id=$1
      GROUP BY org_id,product_name
    ), sales AS (
      SELECT f.* FROM staging.flat_sales_1nf f ${whereSql("f")}
    )
    SELECT sales.product_name,sum(sales.quantity)::integer AS quantity_sold,
      product_prices.catalog_unit_price,
      round(sum(sales.quantity * sales.unit_price),2) AS sale_revenue,
      round(sum(sales.quantity * product_prices.catalog_unit_price),2)
        AS catalog_revenue,
      round(sum(sales.quantity * (
        sales.unit_price - product_prices.catalog_unit_price
      )),2) AS difference
    FROM sales
    JOIN product_prices
      ON product_prices.org_id=sales.org_id
      AND product_prices.product_name=sales.product_name
    GROUP BY sales.product_name,product_prices.catalog_unit_price
    ORDER BY sales.product_name LIMIT 50`,
};

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, inner]) => [key, canonical(inner)]),
    );
  }
  return value;
}
function stableRow(row: SalesRow): string {
  return JSON.stringify(canonical(row));
}

export async function answerBusinessQuestion(
  orgId: string,
  question: BusinessQuestion,
  period?: Period,
  connectionString?: string,
): Promise<SalesRow[]> {
  return withPg(async (client) => {
    const result = await client.query<SalesRow>(
      QUESTION_QUERIES[question],
      params(orgId, period),
    );
    return result.rows;
  }, connectionString);
}

export async function compareDesigns(
  orgId: string,
  question: BusinessQuestion,
  period?: Period,
  connectionString?: string,
): Promise<z.infer<typeof CompareDesignsOutputSchema>> {
  return withPg(async (client) => {
    const queryParams = params(orgId, period);
    // One connection runs queries in order, never concurrently.
    const flatResult = await client.query<SalesRow>(
      FLAT_QUESTION_QUERIES[question],
      queryParams,
    );
    const normalizedResult = await client.query<SalesRow>(
      QUESTION_QUERIES[question],
      queryParams,
    );

    const flatDesign = flatResult.rows;
    const normalizedDesign = normalizedResult.rows;
    const flatSorted = flatDesign.map(stableRow).sort();
    const normalizedSorted = normalizedDesign.map(stableRow).sort();
    const matches =
      flatSorted.length === normalizedSorted.length &&
      flatSorted.every((row, index) => row === normalizedSorted[index]);
    const normalizedSet = new Set(normalizedSorted);
    const flatSet = new Set(flatSorted);
    const flatOnly = flatDesign.filter((row) => !normalizedSet.has(stableRow(row)));
    const normalizedOnly = normalizedDesign.filter(
      (row) => !flatSet.has(stableRow(row)),
    );

    return {
      question,
      period,
      matches,
      flatDesign,
      normalizedDesign,
      differences: matches
        ? []
        : [
            {
              kind: "results_differ" as const,
              message:
                "The flat and normalized results differ. Inspect repeated, inconsistent or otherwise problematic source facts; numeric changes can reflect removed duplicates rather than an error.",
              flatOnly,
              normalizedOnly,
            },
          ],
    };
  }, connectionString);
}

type ColumnRow = {
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
};
type KeyRow = {
  table_name: string;
  key_name: string;
  key_kind: string;
  definition: string;
};

export async function describeSchema(
  connectionString?: string,
): Promise<z.infer<typeof DescribeSchemaOutputSchema>> {
  return withPg(async (client) => {
    const tableNames = [...SALES_TABLES];
    const columns = (
      await client.query<ColumnRow>(
        `SELECT table_name,column_name,data_type,is_nullable
         FROM information_schema.columns
         WHERE table_schema='public' AND table_name=ANY($1::text[])
         ORDER BY table_name,ordinal_position`,
        [tableNames],
      )
    ).rows;
    const keys = (
      await client.query<KeyRow>(
        `SELECT cl.relname AS table_name,con.conname AS key_name,
           con.contype::text AS key_kind,pg_get_constraintdef(con.oid) AS definition
         FROM pg_catalog.pg_constraint con
         JOIN pg_catalog.pg_class cl ON cl.oid=con.conrelid
         JOIN pg_catalog.pg_namespace ns ON ns.oid=cl.relnamespace
         WHERE ns.nspname='public' AND cl.relname=ANY($1::text[])
           AND con.contype IN ('p','f')
         ORDER BY cl.relname,con.conname`,
        [tableNames],
      )
    ).rows;
    const kindName = (kind: string) =>
      kind === "p" ? "primary_key" : kind === "f" ? "foreign_key" : kind;

    return {
      tables: tableNames.map((name) => ({
        name,
        columns: columns
          .filter((column) => column.table_name === name)
          .map((column) => ({
            name: column.column_name,
            type: column.data_type,
            nullable: column.is_nullable === "YES",
          })),
        primaryKeys: keys
          .filter((key) => key.table_name === name && key.key_kind === "p")
          .map((key) => ({
            name: key.key_name,
            kind: kindName(key.key_kind),
            definition: key.definition,
          })),
        foreignKeys: keys
          .filter((key) => key.table_name === name && key.key_kind === "f")
          .map((key) => ({
            name: key.key_name,
            kind: kindName(key.key_kind),
            definition: key.definition,
          })),
      })),
    };
  }, connectionString);
}
