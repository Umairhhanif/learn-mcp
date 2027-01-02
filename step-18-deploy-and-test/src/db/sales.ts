import { z } from "zod";
import { withClient } from "./pg";
import { forTenant } from "./tenant-db";
import {
  ORDER_CREATED_EVENT,
  orderCreatedEventId,
  SALES_THRESHOLD_REACHED_EVENT,
  salesThresholdReachedEventId,
} from "../events";
import { insertOutboxEvent } from "./outbox";
import { tenantEnvelope, type Tenant } from "../tenant";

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

export const FLAT_QUESTION_QUERIES: Record<BusinessQuestion, string> = {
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
  return forTenant(orgId, async (client) => {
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
  return forTenant(orgId, async (client) => {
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
  return withClient(async (client) => {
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

// --- Paginated reads -------------------------------------------------------

export const ListOrdersInputSchema = z
  .object({
    from: z.iso.date().optional().describe("First order date (inclusive)"),
    to: z.iso.date().optional().describe("Last order date (inclusive)"),
    customerId: z.string().min(1).max(64).optional(),
    productId: z.string().min(1).max(64).optional(),
    limit: z.number().int().min(1).max(100).default(20),
    cursor: z
      .string()
      .max(200)
      .optional()
      .describe("nextCursor from the previous page; omit for the first page"),
  })
  .strict();

const OrderRowSchema = z.object({
  order_id: z.string(),
  order_date: z.string(),
  customer_id: z.string(),
  customer_name: z.string(),
  total: z.union([z.number(), z.string()]),
});
export const ListOrdersOutputSchema = z.object({
  orders: z.array(OrderRowSchema),
  nextCursor: z.string().nullable(),
});
// z.input, not z.infer: direct callers may omit limit, and the function
// applies the same default the tool schema does.
export type ListOrdersInput = z.input<typeof ListOrdersInputSchema>;

// A cursor is the last row's key, so the next page continues from it without
// skipping or repeating rows. It carries no data beyond that key.
function encodeCursor(row: { order_date: string; order_id: string }): string {
  return btoa(JSON.stringify({ d: row.order_date, i: row.order_id }));
}
function decodeCursor(cursor: string): { date: string; id: string } {
  try {
    const value = JSON.parse(atob(cursor)) as { d?: unknown; i?: unknown };
    if (typeof value.d !== "string" || typeof value.i !== "string") {
      throw new Error("bad shape");
    }
    return { date: value.d, id: value.i };
  } catch {
    throw new Error("Invalid cursor. Leave it out to start from the first page.");
  }
}

export const LIST_ORDERS_SQL = `SELECT o.order_id, to_char(o.order_date,'YYYY-MM-DD') AS order_date,
   c.customer_id, c.customer_name,
   round(coalesce(sum(oi.quantity * oi.unit_price),0),2) AS total
 FROM orders o
 JOIN customers c ON c.org_id=o.org_id AND c.customer_id=o.customer_id
 LEFT JOIN order_items oi ON oi.org_id=o.org_id AND oi.order_id=o.order_id
 WHERE o.org_id=$1
   AND ($2::date IS NULL OR o.order_date >= $2::date)
   AND ($3::date IS NULL OR o.order_date <= $3::date)
   AND ($4::text IS NULL OR o.customer_id = $4)
   AND ($5::text IS NULL OR EXISTS (
     SELECT 1 FROM order_items x
     WHERE x.org_id=o.org_id AND x.order_id=o.order_id AND x.product_id=$5))
   AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::text))
 GROUP BY o.org_id,o.order_id,o.order_date,c.customer_id,c.customer_name
 ORDER BY o.order_date DESC, o.order_id DESC
 LIMIT $8`;

export async function listOrders(
  orgId: string,
  input: ListOrdersInput,
  connectionString?: string,
): Promise<z.infer<typeof ListOrdersOutputSchema>> {
  const after = input.cursor ? decodeCursor(input.cursor) : undefined;
  const limit = input.limit ?? 20;
  return forTenant(
    orgId,
    async (client) => {
      const result = await client.query<{
        order_id: string;
        order_date: string;
        customer_id: string;
        customer_name: string;
        total: string;
      }>(
        LIST_ORDERS_SQL,
        [
          orgId,
          input.from ?? null,
          input.to ?? null,
          input.customerId ?? null,
          input.productId ?? null,
          after?.date ?? null,
          after?.id ?? null,
          limit + 1, // one extra row tells us whether another page exists
        ],
      );
      const page = result.rows.slice(0, limit);
      const last = page.at(-1);
      return {
        orders: page,
        nextCursor:
          result.rows.length > limit && last ? encodeCursor(last) : null,
      };
    },
    connectionString,
  );
}

export const SummaryGroupSchema = z.enum(["month", "product", "customer"]);
export const GetSalesSummaryInputSchema = z
  .object({
    groupBy: SummaryGroupSchema.describe("How to group the totals"),
    period: PeriodSchema.optional(),
  })
  .strict();
export const GetSalesSummaryOutputSchema = z.object({
  groupBy: SummaryGroupSchema,
  period: PeriodSchema.optional(),
  rows: z.array(SalesRowSchema),
});
export type GetSalesSummaryInput = z.infer<typeof GetSalesSummaryInputSchema>;

// Reuse the reviewed report SQL behind answer_business_question instead of
// keeping a second copy that could drift from it.
export const SUMMARY_QUERIES: Record<z.infer<typeof SummaryGroupSchema>, string> = {
  month: QUESTION_QUERIES.monthly_revenue,
  product: QUESTION_QUERIES.top_products,
  customer: QUESTION_QUERIES.best_customers,
};

/** Small totals that fit a model's context; not a whole table. */
export async function getSalesSummary(
  orgId: string,
  input: GetSalesSummaryInput,
  connectionString?: string,
): Promise<z.infer<typeof GetSalesSummaryOutputSchema>> {
  return forTenant(
    orgId,
    async (client) => {
      const result = await client.query<SalesRow>(
        SUMMARY_QUERIES[input.groupBy],
        params(orgId, input.period),
      );
      return { groupBy: input.groupBy, period: input.period, rows: result.rows };
    },
    connectionString,
  );
}

// --- Transactional write ---------------------------------------------------

const OrderLineInputSchema = z
  .object({
    productId: z.string().min(1).max(64),
    quantity: z.number().int().min(1).max(10_000),
  })
  .strict();

export const CreateOrderInputSchema = z
  .object({
    customerId: z.string().min(1).max(64),
    orderDate: z.iso.date().describe("Order date, YYYY-MM-DD"),
    items: z.array(OrderLineInputSchema).min(1).max(50),
  })
  .strict();
export const CreateOrderOutputSchema = z.object({
  orderId: z.string(),
  orderDate: z.string(),
  customerId: z.string(),
  total: z.number(),
});
export type CreateOrderInput = z.infer<typeof CreateOrderInputSchema>;

/** An error a caller can fix by changing the input, not retrying blindly. */
export class OrderInputError extends Error {}

// Exported so the query review test (test/query-review.spec.ts) can check every
// business query names org_id. Keep that true if you edit them.
export const CREATE_ORDER_SQL = {
  customer: `SELECT customer_id, customer_name
             FROM customers WHERE org_id=$1 AND customer_id=$2`,
  header: `INSERT INTO orders (org_id,order_id,customer_id,order_date)
           VALUES ($1,$2,$3,$4::date)`,
  line: `INSERT INTO order_items (org_id,order_id,product_id,quantity,unit_price)
         SELECT $1,$2,product_id,$4,unit_price
         FROM products WHERE org_id=$1 AND product_id=$3`,
  total: `SELECT round(sum(quantity * unit_price),2) AS total
          FROM order_items WHERE org_id=$1 AND order_id=$2`,
  monthlyThreshold: `SELECT monthly_sales_threshold::float8 AS threshold
                     FROM company_settings WHERE org_id=$1`,
  monthTotal: `SELECT round(coalesce(sum(oi.quantity * oi.unit_price),0),2)::float8 AS total
               FROM orders o
               JOIN order_items oi
                 ON oi.org_id=o.org_id AND oi.order_id=o.order_id
               WHERE o.org_id=$1
                 AND o.order_date >= date_trunc('month', $2::date)::date
                 AND o.order_date < (date_trunc('month', $2::date) + interval '1 month')::date`,
} as const;

/** Who caused an order, so its outbox events carry the step 7 envelope. */
export type CreateOrderOrigin = {
  tenant: Pick<Tenant, "orgId" | "userId">;
  requestId: string;
};

/** Insert one order and its lines, or nothing at all. */
export async function createOrder(
  orgId: string,
  input: CreateOrderInput,
  connectionString?: string,
  origin?: CreateOrderOrigin,
): Promise<z.infer<typeof CreateOrderOutputSchema>> {
  // Duplicate products would collide on the order_items primary key.
  const productIds = input.items.map((item) => item.productId);
  if (new Set(productIds).size !== productIds.length) {
    throw new OrderInputError(
      "Each product may appear once per order; combine its quantities.",
    );
  }
  if (origin && origin.tenant.orgId !== orgId) {
    throw new Error("Order origin company does not match the order company");
  }

  return forTenant(
    orgId,
    async (client) => {
      const customer = await client.query<{
        customer_id: string;
        customer_name: string;
      }>(CREATE_ORDER_SQL.customer, [orgId, input.customerId]);
      if (customer.rowCount === 0) {
        throw new OrderInputError(
          `Unknown customer "${input.customerId}". Ask for the customer list first.`,
        );
      }

      const orderId = `o-${crypto.randomUUID()}`;
      await client.query(CREATE_ORDER_SQL.header, [
        orgId,
        orderId,
        input.customerId,
        input.orderDate,
      ]);

      for (const item of input.items) {
        // unit_price is copied from the catalog at sale time, as step 5
        // designed: a later price change must not rewrite this sale.
        const line = await client.query(CREATE_ORDER_SQL.line, [
          orgId,
          orderId,
          item.productId,
          item.quantity,
        ]);
        if (line.rowCount === 0) {
          throw new OrderInputError(
            `Unknown product "${item.productId}". Ask for the product list first.`,
          );
        }
      }

      const total = await client.query<{ total: string }>(
        CREATE_ORDER_SQL.total,
        [orgId, orderId],
      );
      const totalNumber = Number(total.rows[0]?.total ?? 0);

      // Tool calls pass the verified tenant. Direct test/internal calls that
      // omit it still record a complete envelope rather than an empty user.
      const envelope = origin
        ? tenantEnvelope(
            { orgId: origin.tenant.orgId, userId: origin.tenant.userId },
            origin.requestId,
          )
        : tenantEnvelope(
            { orgId, userId: "service:create-order" },
            crypto.randomUUID(),
          );
      const eventTenant = {
        userId: envelope.userId,
        requestId: envelope.requestId,
      };

      // Outbox writes share this transaction: if any line or threshold check
      // fails, the order and its events all roll back together.
      await insertOutboxEvent(client, {
        orgId,
        eventId: orderCreatedEventId(orderId),
        eventName: ORDER_CREATED_EVENT,
        payload: {
          orderId,
          orderDate: input.orderDate,
          customerName: customer.rows[0]!.customer_name,
          total: totalNumber,
          currency: "PKR",
        },
        tenant: eventTenant,
      });

      const settings = await client.query<{ threshold: number }>(
        CREATE_ORDER_SQL.monthlyThreshold,
        [orgId],
      );
      const threshold = Number(settings.rows[0]?.threshold ?? 0);
      if (threshold > 0) {
        const monthResult = await client.query<{ total: number }>(
          CREATE_ORDER_SQL.monthTotal,
          [orgId, input.orderDate],
        );
        const monthTotal = Number(monthResult.rows[0]?.total ?? 0);
        if (monthTotal >= threshold) {
          const month = input.orderDate.slice(0, 7);
          // The primary key (org_id, event_id) makes this once per month and
          // threshold value even when two orders commit at the same time.
          await insertOutboxEvent(client, {
            orgId,
            eventId: salesThresholdReachedEventId(month, threshold),
            eventName: SALES_THRESHOLD_REACHED_EVENT,
            payload: {
              month,
              total: monthTotal,
              threshold,
              currency: "PKR",
            },
            tenant: eventTenant,
          });
        }
      }

      return {
        orderId,
        orderDate: input.orderDate,
        customerId: input.customerId,
        total: totalNumber,
      };
    },
    connectionString,
  );
}

