# Step 06 notes

Live `/mcp` URL: https://learn-mcp-step-06.umairhhanif0.workers.dev/mcp

## Which check catches which bug

Row-level security (RLS) is the second guard behind the tool code: policies
compare `org_id` with `current_setting('app.tenant_id', true)`, set once per
transaction by `forTenant` in `src/db/tenant-db.ts`. The checks below overlap on
purpose, and each one catches something the others cannot.

| Planted bug | Caught by | Why |
| --- | --- | --- |
| A policy with `WITH CHECK (true)` | `test/tenant-isolation.spec.ts` (data matrix) | The matrix tries to write another company's row as the connector. `USING` still hides rows on read, but a permissive `WITH CHECK` lets the write through, and the test sees the foreign row appear. |
| A query outside `forTenant` | data matrix | Outside `forTenant` no company is set, so on a connection with `BYPASSRLS` (the Neon owner is `neon_superuser`) every company's rows are visible. The matrix asks as one company for every table and tool and finds another company's data. |
| A tool query with no `org_id` in its `WHERE` | `test/query-review.spec.ts` | The matrix **cannot** catch this: `forTenant` still sets the company, so RLS filters the rows and nothing leaks in the test. The leak only appears where the policies are bypassed or absent, which is why the query text itself is reviewed for `org_id`. |

Notes:

- A policy with no `WITH CHECK` at all is not a leak: PostgreSQL then checks
  new rows with `USING`. Only an explicit `WITH CHECK (true)` opens the write.
- `TRUNCATE` is not covered by RLS, so it is revoked from `sales_connector` and
  the test asserts the role has no `TRUNCATE` right. The table owner keeps it
  implicitly (a privilege cannot be revoked from the owner), which is another
  reason the Worker only ever connects as the connector, and the owner role is
  used for migrations and scripts alone.
- `list_orders` and `create_order` report the same "Unknown customer" or
  "Unknown product" whether the row is missing or belongs to another company,
  because the policy hides the other company's row: there is no separate
  "no access" answer to leak its existence.
- `scripts/seed-company.ts` sets the company per phase on its own dedicated
  connection, since `FORCE` applies the policies to the owner too.
  `scripts/demo-anomalies.mjs` only touches the `staging` schema, which has no
  policies and no connector access.

The drills were run against the dev branch with `TEST_DATABASE_URL` set, each
bug planted, run, and reverted:

- `WITH CHECK (true)` on the policies: the matrix failed on the cross-company
  write test (the insert resolved instead of being refused).
- A table query outside `forTenant`: the matrix failed on all five tables,
  because the scratch database's owner is a `neon_superuser` with `BYPASSRLS`.
- A report query with no `org_id` filter: the matrix **passed** (RLS still
  filtered the rows), and the query review failed, naming `monthly_revenue` and
  `summary_month`.

Because the owner has `BYPASSRLS`, the matrix sets `SET LOCAL ROLE
sales_connector` before it reads, so it tests the role the Worker really uses.

## Practice questions

Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B, 11 A, 12 D, 13 D, 14 B, 15 C

## Reflection

- What I learned: row-level security is a second guard behind my code. Even if a query forgets its company filter, the database hides other companies' rows. I also learned that the company must be set inside each transaction, because a pooled connection is shared.
- What was hard, and how I got past it: the database tests failed at first because the Neon owner role can bypass row-level security. I got past it by making the test act as the connector role (`sales_connector`), which is the role the Worker really uses. My first query check was also too loose, so I tightened it until it caught the planted bug.
- What I will learn next on my own: how multi-tenant routing works when one server serves many companies, which is step 7.
