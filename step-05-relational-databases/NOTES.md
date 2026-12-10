# Step 05 notes

Live /mcp URL: https://learn-mcp-step-05.umairhhanif0.workers.dev/mcp

## Normalization walkthrough

The numbered migrations preserve each earlier design; they do not rewrite an
already-applied migration.

1. **Flat source.** `staging.flat_sales` holds one order line per row. Customer,
   order and product facts repeat. A few semicolon-separated cells hold several
   products. An update anomaly, insert anomaly, delete anomaly and a customer
   with inconsistent repeated city data are removed in the normalized copy.
2. **1NF — `staging.flat_sales_1nf`.** Every cell has one value; no repeating
   groups. Semicolon-separated product name/category/price cells are split into
   separate order lines. Single-value cells are unchanged.
3. **2NF — `staging.*_2nf`.** With order-line key
   `(org_id, order_id, product_name)`, facts that depend on only order or only
   product are split. `customers_2nf`, `orders_2nf`, `products_2nf` and
   `order_items_2nf` result. Quantity and sale `unit_price` still depend on
   order + product.
4. **3NF — `customers`, `categories`, `products`, `orders`, `order_items`.**
   Facts keyed by customer, category or product are stored once. Product category
   is referenced by `category_id`. IDs are stable per-company hashes. All keys
   include `org_id`; every foreign key includes `org_id`.
5. **Copy on purpose.** `order_items.unit_price` records what was paid. It is
   not derivable safely from current `products.unit_price`, because catalog
   prices can change after a sale.
6. **Constraints and migrations.** `NOT NULL`, `CHECK`, `UNIQUE`, `PRIMARY KEY`
   and `FOREIGN KEY` protect facts; named migration files apply once in order
   through `schema_migrations`, in one transaction each, under an advisory lock.

```mermaid
erDiagram
    CUSTOMERS ||--o{ ORDERS : places
    CUSTOMERS {
        text org_id PK
        text customer_id PK
        text customer_name
        text customer_email
        text customer_city
    }
    ORDERS ||--o{ ORDER_ITEMS : contains
    ORDERS {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
    }
    CATEGORIES ||--o{ PRODUCTS : groups
    CATEGORIES {
        text org_id PK
        text category_id PK
        text category_name
    }
    PRODUCTS ||--o{ ORDER_ITEMS : appears_on
    PRODUCTS {
        text org_id PK
        text product_id PK
        text product_name
        text category_id FK
        numeric unit_price
    }
    ORDER_ITEMS {
        text org_id PK
        text order_id PK
        text product_id PK
        integer quantity
        numeric unit_price
    }
```

## Build and check

```bash
npm run db:migrate                 # applies db/migrations/0001...0005
npm run db:migrate                 # applies nothing on a re-run
npm run db:seed -- --org <orgId>   # copies org_demo into your company
npm test
npm run typecheck
```

Production stores `DATABASE_URL` as a Wrangler secret. Local development uses a
git-ignored `.dev.vars`. Migrations prefer `DATABASE_URL_UNPOOLED` (direct
Neon), then `DATABASE_URL`. `D1` remains authentication-only; `NOTES` in Workers
KV is no longer used. No `org_id` or `user_id` is ever accepted as tool input.

## Practice questions (step 05 README)

Q1-C, Q2-A, Q3-D, Q4-B, Q5-A, Q6-C, Q7-B, Q8-D, Q9-A, Q10-C, Q11-D, Q12-C, Q13-B, Q14-B, Q15-A

Short form: `Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C, 11 D, 12 C, 13 B, 14 B, 15 A`

## Submission checklist status

Checked on 2026-12-10 against the working tree.

- ✅ Fork synced with the bootcamp repo (`main` tracks `origin/main`, no divergence)
- ⏳ All code in `step-05-relational-databases/` and pushed: the files are still uncommitted in the working tree, so commit and push them in GitHub Desktop
- ✅ No secrets committed (`.dev.vars`, `.env.*` and `.neon` are git-ignored; `.dev.vars.example` holds placeholders only; no connection string appears in tracked files)
- ✅ Server deployed to my Cloudflare account: https://learn-mcp-step-05.umairhhanif0.workers.dev/mcp (`/mcp` answers 401 without a token by design, and the tools answer after sign-in)
- ✅ Migrations run cleanly on a fresh Neon branch (`step-05-fresh`: 5 applied; re-run: 5 skipped)
- ✅ NOTES.md has the 1NF, 2NF and 3NF walkthrough and the ER diagram
- ✅ Works in claude.ai / Claude Desktop
- ✅ Works in ChatGPT (custom MCP server)
- ⏳ Screenshots `claude.png` and `chatgpt.png` are in this folder; commit them with the step
- ✅ NOTES.md starts with this step's live `/mcp` URL
- ✅ Reflection written (the three lines below)
- ⏳ Tagged `step-05-done` and pushed (no such tag exists yet; create it in GitHub Desktop)
- ❔ Submitted through the form with the fork URL, the last step completed and the live server URL

## Reflection

- What I learned: how 1NF, 2NF and 3NF each remove a class of anomaly (update, insert and delete), and how a multi-tenant schema keeps every fact owned by one company by putting `org_id` in every key and foreign key.
- What was hard and how I got past it: the deployed Worker could not reach Neon even though the database was healthy; instead of retrying blindly I checked the actual secret value and found it was wrapped in quotes, then fixed it and redeployed.
- What I will learn next on my own: how Hyperdrive pools connections from Workers and how row-level security enforces the tenant inside the database, in step 6.


