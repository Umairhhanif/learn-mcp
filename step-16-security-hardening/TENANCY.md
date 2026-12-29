# Tenancy decision record

This record covers Step 07's choice of data tenancy model for Stockroom's sales
server. It compares the three models Postgres offers, states the decision and
its triggers, and lists every place the server touches company data today with
the tenant context each one uses. The results of the cross-tenant suite are at
the end.

## The three models

| | Shared schema | Schema per company | Database (or Neon project) per company |
| --- | --- | --- | --- |
| What it is | One set of tables; every row carries `org_id` | One named set of tables per company in one database | A separate database, or a separate Neon project, per company |
| What stops a forgotten filter | Row-level security forced on every table | The schema the connection is set to use | The database the connection opened |
| Cost per extra company | A few rows | A set of tables | A database (and usually its own compute) |
| Migrations | Written once, run once | Run once per company schema | Run once per company database |
| Noisy neighbours | One company's heavy queries share the database's compute with everyone | Same database, more catalog pressure | Its own compute, isolated |
| Backups / point-in-time recovery | Whole database; restoring one company's rows means filtering an export | Whole database | Per company (Neon restores a project or branch independently) |
| Compliance (region, retention) | Everyone shares one region and one retention policy | Same database region | Each company can sit in its own region with its own retention |

## Comparison

**Isolation.** Shared schema is the weakest *architecturally* and the strongest
*in practice* for this server, because isolation is enforced by the database on
every row (row-level security with `FORCE`, a connector role with
`NOBYPASSRLS`), not by the application remembering a `WHERE` clause. A schema
per company moves the decision to the connection's `search_path`: a bug that
runs a query without setting the schema reads whichever schema the connection
last used. A database per company removes the shared surface entirely, which is
why enterprise contracts ask for it.

**Cost.** Shared schema adds rows, not infrastructure: one database, one
compute, one migration. Schema per company adds a set of tables per customer and
makes the catalog grow with every customer. A database per company adds compute
per customer; on Neon free plans it also counts against the branch/project
limits, so it is a paid-tier choice.

**Migrations.** Shared schema runs the numbered migrations once. A schema per
company and a database per company run the same migration once per customer,
and nothing in Postgres keeps them in step: a drift-check or a script that
applies every pending migration to every tenant database is mandatory, not
optional.

**Noisy neighbours.** In shared schema one large import can slow everyone; the
first fix is per-company limits, the second is moving that company to a
dedicated database. A database per company isolates compute by construction but
multiplies the number of computes to monitor.

**Backups and recovery.** With shared tables, a restore is all-or-nothing for
the whole database, and a per-company recovery is an export filtered by
`org_id`. A dedicated database (or Neon project) allows point-in-time recovery
per company without touching the others, and lets one company's backup schedule
differ.

**Compliance.** A contract that requires data in a named region, or its own
retention window, is easiest to satisfy with its own database or project in
that region. Shared tables cannot give one company a different region.

## Decision

**Shared schema with row-level security for every company by default. A
dedicated Neon database for an enterprise tier, behind one tenant router.**

Every company starts in the shared tables. The server moves one company to its
own database only for a written reason, recorded in this file or in the
customer's contract:

- the contract requires its data in its own database, or in a specific region;
- its load is large enough to slow other companies, and per-company limits are
  not enough;
- it requires its own backup or retention schedule.

The bootcamp demonstrates the enterprise tier with a dedicated Neon database
and its own Hyperdrive config. Neon also offers a project per customer; a branch
inside this project is used here because it is the smallest change that keeps
the same migrations and tool code.

### Consequences

- **One place resolves the tenant.** `resolveTenant()` reads the company from
  the verified token and re-checks the user's membership and current role in D1
  on every request. No tool, resource or prompt ever accepts an `org_id` or
  `user_id`.
- **One way to reach business data.** `forTenant()` starts a transaction, sets
  `app.tenant_id` with `set_config(..., true)` (transaction-local), runs the
  work and commits. Every reviewed query also names `org_id = $1`.
- **The database is the second lock.** Every business table has row-level
  security enabled and forced, and the Worker's role cannot bypass it. Hyperdrive
  query caching stays off, because a cache cannot see the company setting.
- **The tier stays hidden from tools.** A `tenants` catalog row (`org_id`,
  `tier`, `database_binding`) is the routing source of truth, and
  `src/db/tenant-router.ts` turns it into a connection: shared companies use
  the shared Hyperdrive config, an enterprise company uses its own. `forTenant()`
  is the only caller, so tools call the same functions and never see the tier.
  The catalog row is protected by the same row-level security as business data;
  a company with no row is on the shared tables.
- **Migrations reach every tenant database.** `npm run db:migrate:all` applies
  each numbered migration to the shared database and to every dedicated one, in
  one run, so the schemas never drift.
- **Names carry the company.** KV keys, Durable Object names, queue messages,
  Workflow runs, tasks and events all start from the tenant helpers, so later
  steps inherit the rule instead of re-deciding it.

## Where the tenant travels today

The baseline is the code copied from Step 06. Each row names a place the server
touches company data and how that place gets the tenant context. Rows marked
*planned* are built later in this step.

| Place | What it touches | How it gets the tenant context |
| --- | --- | --- |
| `/mcp` request wrapper (`src/index.ts`) | Verified token claims | Reads `claims.org_id` and `claims.sub`, refuses a token with no company; calls `resolveTenant()` on every request. This is the only source of the company. |
| `resolveTenant()` (`src/tenant.ts`) | D1 `member` table and the organization's metadata | Queries the caller's membership in the token's company on every call, returning `{ userId, orgId, role, tier }` or 403. `tier` comes from the company's `metadata` (`{"tier":"enterprise"}`), defaulting to `shared`, so no extra database round trip. Removal or demotion takes effect on the next call. |
| Tool handlers (`src/index.ts`) | Every business tool | Receive the resolved `Tenant` from the request wrapper; pass `tenant.orgId` to the data functions. No tool schema has a company or user input. |
| `describe_schema` | Postgres catalog | Reads table and key metadata only, no rows; the schema is shared by all companies, so there is no per-company data to scope. |
| Business reads and writes (`src/db/sales.ts`) | `customers`, `categories`, `products`, `orders`, `order_items` | Every function calls `forTenant(orgId, ...)`; every query filters `org_id = $1`; row-level security enforces the same value inside the transaction. |
| `forTenant()` (`src/db/tenant-db.ts`) | Transaction setting | Sets `app.tenant_id` per transaction with `set_config(..., true)`; commits or rolls back, so a pooled connection keeps nothing after the call. |
| `list_company_members` | D1 `member` and `user` tables | Admin-only check on the resolved role, then reads members of `tenant.orgId` only. |
| Sign-in, consent and select-company pages (`src/index.ts`, `src/pages.ts`) | Session, memberships, consent | Companies are listed from the signed-in user's memberships; the active company is set with Better Auth's organization plugin; the consent's `referenceId` becomes the token's `org_id` claim. A user with several companies picks one before the token is issued, then reconnects to switch. |
| OAuth token claims (`src/auth-plugins.ts`) | Access token | `customAccessTokenClaims` seals the consent's company into `org_id`; the connector never reads a company from a header, a tool input, the URL or the model's words. |
| SSO registration page (`/company/sso`, `src/index.ts`, `src/company-sso.ts`) | D1 `sso_provider` | A signed-in browser session; the page resolves the session's active company and checks the caller's admin role before Better Auth is called. The provider is registered with that `organizationId`, so its staff are provisioned into that company. The client secret is typed on the page, never into a chat. |
| SSO sign-in (`/sign-in-sso`, `/sign-in/sso-callback`) | Session, `member`, `sso_provider` | The provider is matched from the work email's domain; Better Auth's organization provisioning adds the user to the provider's company with `defaultRole: "member"`; the callback then resumes the MCP OAuth flow with the same `oauth2Continue` as a password sign-in. |
| Error text returned to the model | Messages | Today some error text includes the underlying database message. Must stay free of row values and of any hint that another company exists; identical "not found" replies for a wrong ID and an ID in another company. **Planned check.** |
| Worker logs | `console.error` lines | Today they carry no company or user fields. **Planned:** every tool call writes one line naming company, user, app, tool, outcome and duration, never token, inputs or results. Added with the later observability step. |
| Workers KV | `COMPANY_SETTINGS` namespace | Company settings cached under `tenantKey(ctx, "settings")`, i.e. `org:<orgId>:settings`, with a one-hour TTL; an update deletes that company's key only. A shared cache therefore never hands one company another's settings. |
| Durable Objects, Queues, Workflows, Tasks, Events | None yet | **Planned:** `tenantObjectName(ctx)` (`org:<orgId>:user:<userId>`) and the `TenantEnvelope` type (`orgId`, `userId`, `requestId`), used by every later step. Both helpers exist and are unit-tested. |
| Company settings, invites and removals | Neon `company_settings` rows, D1 `invitation` and `member` rows | Settings are read and written inside the tenant transaction (RLS-forced) and cached under the company key. `invite_member` and `remove_member` check the caller's admin role themselves, then write through Better Auth's database adapter, always scoped to `tenant.orgId`. See **Invitations without email** below. |
| Migration, seed and demo scripts (`scripts/`) | Every table, as the owner | Operator tools, never reachable from a tool call. They take an explicit `--org`, set the company per connection, and are the only code that uses the owner role; the Worker uses the connector role. `register-tenant.ts` writes the routing row; `migrate-all.ts` runs every migration on every tenant database. |
| Enterprise-tier database and router | `tenants` catalog, dedicated Neon database, own Hyperdrive config | The catalog is read from the shared database inside the company's transaction; `tenantDatabase()` returns the shared connection or the company's own binding; `forTenant()` uses it. Tools never see the tier. The same migrations run on both databases. |

There are no MCP resources or prompts in this server: the tool surface is all it
exposes. If either is added later, it resolves the tenant the same way (a
request wrapper, never an input field).

## Invitations without email

The `invite_member` tool writes an invitation through Better Auth's database
adapter and returns an accept link; the server sends no email. So the link is
the only thing that can deliver the invitation, and it may be forwarded or
shared by mistake. The limit this design accepts:

- **Accepting requires a signed-in browser session, a verified email, and an
  exact match with the invitation's email address.** The accept page refuses
  anyone else, even a member of the same company.
- The invitation expires after seven days and can be accepted once.
- The admin who shares the link decides who can receive it; the server cannot
  prove the right person opened it, only that the person who accepted it
  controls the invited address.
- A removed member loses access on their next call, because membership is
  re-read from D1 on every request; their existing token keeps working only
  until the next request's check.

## Per-company single sign-on

The `@better-auth/sso` plugin lets a company's staff sign in with the identity
provider (OIDC or SAML) their IT team already runs. The provider is registered
on the admin page `/company/sso`, which requires a signed-in company admin, and
it is registered **with that company's `organizationId`**.

**How this differs from the step 4 setup.** Step 4 added the SSO plugin so that
people could sign in with a company account at all. A provider registered there
belongs to the application, not to a customer: after sign-in, Better Auth knows
who the person is, but not which company they work for, so the company still
came from the app's own organization picker. Here the provider is linked to one
organization, and Better Auth's *organization provisioning* adds the user to
that organization as a member (`defaultRole: "member"`). The identity provider
the person signed in through decides the company; nobody types or picks a
company ID. SSO still only proves identity: every request re-checks membership
and role in D1, and the role decides what the call may do.

**When someone belongs to two companies.** The SSO sign-in adds (or confirms)
one membership; it removes nothing. A person who is a member of company A and
company B keeps both. Provisioning does nothing if they are already a member
of the provider's company, and it does not accept or cancel a pending
invitation. Because a connector token speaks for one company for its whole
life, their next connection still chooses one company at consent: they pick
either A or B, get a token for it, and reconnect to work in the other. If the
same email domain is registered to providers in two companies, the provider
chosen at sign-in (`organizationSlug`, `providerId`, or the domain match)
decides; keep one domain per provider to keep that deterministic.

To let OIDC discovery reach an identity provider, put its origin in
`SSO_TRUSTED_ORIGINS` (comma-separated). The provider's redirect URI is shown
after registration and must be registered at the IdP.

## Cross-tenant test results

`test/tenancy/isolation.spec.ts` runs under `npm test` with two companies:
`org-a` on the shared database and `org-b` on a dedicated database, plus a stray
`org-b` row planted in the shared database. All 11 tests pass; the table below is
the run from the deployed step.

| # | Attack from `org-a` | Expected and observed | Test |
| --- | --- | --- | --- |
| 1 | Ask the router for `org-b`'s data | Router returns B's dedicated connection, A's shared connection; no crossover | `routes each company to its own database` |
| 2 | Call every tool, guessed `b-customer` IDs included | B's customer and settings never appear; `create_order` and `remove_member` fail | `keeps B's data out of every A tool` |
| 3 | Write settings and invite into B | Settings save under A and clear only A's KV key; invitation carries `org-a` | `writes settings and invitations only for its own company` |
| 4 | Run `SELECT` with the `WHERE org_id` removed | RLS returns A's rows only; B's stray row stays hidden | `still blocks B when a query loses its WHERE clause` |
| 5 | Read B through B's own connection | B's dedicated database returns B's rows and no A rows | `keeps the dedicated company's data in its own database` |
| 6 | Guess a note or resource URI for B | No resources or prompts exposed; the read returns no content | `exposes no resource or prompt that could reach another company` |
| 7 | Read a KV key under B's prefix | A's `get_company_settings` returns A's value, never `BHD` | `never shares a KV entry between companies` |
| 8 | Look for a tool input that names a company or user | No tool's input schema has `orgId`, `org_id`, `userId` or `user_id` | `exposes no tool input that names a company or user` |
| 9 | Resolve a company the user does not belong to | `resolveTenant("org-b", "user-a")` returns `null`; list shows A only | `refuses a company the user does not belong to` |
| 10 | Call the admin tool after demotion | Role re-read as `member`; `update_company_settings` refused | `drops an admin's rights on the next call after demotion` |
| 11 | Call any tool after removal | `resolveTenant` returns `null` on the very next call | `loses access on the next call after removal` |
| 11 | Inspect every tool's input schema | No property is named `orgId`, `org_id`, `userId` or `user_id` | `exposes no tool input that names a company or user` |

Test 4 is the suite's proof that it can fail: it deliberately removes the
`WHERE` clause and lets row-level security be the only guard. A planted leak
elsewhere would have to survive the same guard to pass.
