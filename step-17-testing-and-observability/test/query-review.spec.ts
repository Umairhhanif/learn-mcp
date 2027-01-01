import { describe, expect, it } from "vitest";
import { IMPORT_SQL } from "../src/db/imports";
import { OUTBOX_SQL } from "../src/db/outbox";
import { REPORT_SQL } from "../src/db/reports";
import { CONSUMER_SQL } from "../src/order-import-consumer";
import {
  CREATE_ORDER_SQL,
  FLAT_QUESTION_QUERIES,
  LIST_ORDERS_SQL,
  QUESTION_QUERIES,
  SUMMARY_QUERIES,
} from "../src/db/sales";

// The data matrix cannot catch every bug: row-level security still hides the
// other company's rows from a query that forgot its own org_id filter, so the
// leak only shows up when the policies are bypassed. This check reads the
// query text instead, and fails when a business query stops naming org_id.
const ALL_QUERIES: Record<string, string> = {
  ...QUESTION_QUERIES,
  ...Object.fromEntries(
    Object.entries(FLAT_QUESTION_QUERIES).map(([name, sql]) => [
      `flat_${name}`,
      sql,
    ]),
  ),
  ...Object.fromEntries(
    Object.entries(SUMMARY_QUERIES).map(([name, sql]) => [
      `summary_${name}`,
      sql,
    ]),
  ),
  list_orders: LIST_ORDERS_SQL,
  ...Object.fromEntries(
    Object.entries(CREATE_ORDER_SQL).map(([name, sql]) => [
      `create_order_${name}`,
      sql,
    ]),
  ),
  ...Object.fromEntries(
    Object.entries(IMPORT_SQL).map(([name, sql]) => [`imports_${name}`, sql]),
  ),
  ...Object.fromEntries(
    Object.entries(CONSUMER_SQL).map(([name, sql]) => [
      `consumer_${name}`,
      sql,
    ]),
  ),
  ...Object.fromEntries(
    Object.entries(REPORT_SQL).map(([name, sql]) => [`reports_${name}`, sql]),
  ),
  ...Object.fromEntries(
    Object.entries(OUTBOX_SQL).map(([name, sql]) => [`outbox_${name}`, sql]),
  ),
};

// A filter bound to a parameter (`org_id=$1`) or a column list on an insert.
// A join like `oi.org_id=o.org_id` is not a filter, so it must not count.
const ORG_SCOPED = /\borg_id\s*=\s*\$\d|\(org_id\b/;

describe("business queries", () => {
  it("every reviewed query names org_id", () => {
    const missing = Object.entries(ALL_QUERIES)
      .filter(([, sql]) => !ORG_SCOPED.test(sql))
      .map(([name]) => name);
    expect(missing).toEqual([]);
  });
});
