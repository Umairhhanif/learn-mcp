# Architecture boundaries: `learn-mcp-step-18`

These rules were decided together with the learner after reading the code as it exists today. They are the control for a codebase that an AI writes most of: each rule names the one place responsible for a risky job, and [`scripts/check-architecture.sh`](scripts/check-architecture.sh) fails any change that crosses a boundary. Running the check is part of CI.

**Rule changes and code changes are separate commits.** Never change a rule and the code it governs in the same change. If the check fails on code nobody changed, stop and decide whether the rule or the code is wrong before proceeding.

## R1 — Transactions and tenant context

**Only `src/db/tenant-db.ts` and `src/db/tenant-router.ts` may open a database transaction (`BEGIN`) or call `set_config('app.tenant_id', ...)`.**

- Neon's shared tables hold every company's rows. Row-level security filters them on `current_setting('app.tenant_id', true)`, and `set_config(..., true)` is transaction-local because a pooled connection outlives one request. Setting the company anywhere else risks showing one company's data to another.
- Tools, resources, widgets and service modules call `forTenant()` (`src/db/tenant-db.ts`) or `tenantDatabase()` (`src/db/tenant-router.ts`); they never open a transaction themselves and never import the `pg` driver directly.
- `src/db/pg.ts` creates the short-lived `pg` client; `src/db/tenant-db.ts` and `src/db/tenant-router.ts` wrap it in the tenant transaction.

## R2 — Tenant-scoped names, keys and envelopes

**Only `src/tenant.ts` defines the `org:` prefix and builds tenant KV keys, Durable Object names and background-job tenant envelopes** (`tenantKey`, `tenantObjectName`, `companyObjectName`, `tenantEnvelope`).

- Every KV key, Durable Object name, cache entry and log field starts with the verified company (`org:<orgId>:...`), built from the verified token — never from tool input. A Durable Object name is derived from the company and user IDs, or the company alone, never from a tool argument.
- Exception: `src/event-subscriptions.ts` checks that its own Durable Object name starts with `"org:"` when reading `this.ctx.id.name`; it validates a name, it does not construct one.
- **No tool input schema accepts `orgId` or `userId`** (`src/index.ts`). The company and user come only from the verified token resolved once per request.

## R3 — Secrets from env

**Only `src/auth.ts`, `src/security.ts`, `src/db/pg.ts` and `scripts/` may read secrets from env.**

- `BETTER_AUTH_SECRET` (`src/auth.ts`), `HMAC_SECRET` for sealing confirmation `requestState` (`src/security.ts`), and the Hyperdrive/Neon connection string (`src/db/pg.ts`, migration scripts) are the only secrets the server needs.
- Tools, resources and widgets never read secrets; structured tool-call logs and traces record only routing and timing fields, never secret values.

## R4 — Folder imports

- **`src/db/` alone imports the `pg` driver at runtime.** Service modules in `src/` call `src/db/*`; they do not import `pg` or `src/db/pg.ts` directly.
- **`src/index.ts` registers tools, resources and widgets and calls service modules**; it never imports the database driver directly.
- **`widgets/` imports only React, `@modelcontextprotocol/ext-apps`, its own local files (`./shared`, CSS) and standard type imports.** Widgets run in a sandboxed iframe and have no access to `src/`, `cloudflare:workers`, secrets or the database.

## What `scripts/check-architecture.sh` checks, and what it cannot catch

The script searches source text for each rule above that a search can enforce and prints the rule name, file and line for every violation. It fails (non-zero) if a required folder is missing, if no source files are found, or if a search itself fails.

It **cannot catch**: dynamic imports whose target is computed at run time; strings built by concatenation or interpolation across lines; indirect violations through a helper that is itself allowed to touch the database; whether an allowed file really calls `set_config` inside a transaction; whether a secret is logged after being read; or violations in `test/`, `widgets/generated/` and `scripts/` (review those by hand).
