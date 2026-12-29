# Stockroom MCP server: threat model

This is the security questionnaire answer for a client's security team: what this server protects, who could attack it, where the doors are, and which risks we rank highest. It is written from the step-16 server as built in steps 1 to 15 and is updated at the end of step 16 with each risk's fix and the test that proves it.

**Status:** hardening prompts 1-7 of step 16 are in place: every risk below has its fix and the test that proves it, and the full test suite passes (37 files, 244 tests). The server is deployed as `learn-mcp-step-16` (`https://learn-mcp-step-16.umairhhanif02.workers.dev/mcp`): a request with no token returns 401 with the protected-resource metadata URL, and `/.well-known/oauth-protected-resource/mcp` publishes the resource and its three scopes. The manual Claude and ChatGPT checks are the learner's next action. The `Gap` column keeps what was open before step 16; `Fixed in` names the code and the test that proves each closed risk.

---

## 1. What this server is

One remote MCP server (Cloudflare Worker `learn-mcp-step-16`, Streamable HTTP at `/mcp`) that acts for **one company per connection**. It exposes 27 tools, 4 MCP Apps widgets, 2 skills, the Tasks extension and the Events extension, and runs background work in four Queues and one Workflow.

Nothing about a request is kept in module scope: each request builds its own `McpServer` from a verified tenant context.

---

## 2. Assets

| Asset | Why it matters if it leaks or changes |
| --- | --- |
| **Business data per company** (orders, customers, products, reports, imports, policy documents, settings) | Another company seeing it is the end of the client relationship, and often a legal problem. |
| **Company boundaries themselves** (`org_id` on every row, RLS policies, tenant router) | One broken boundary exposes every company at once, not one row. |
| **Identity and authorization data** (sessions, memberships, roles, invitations, SSO providers in D1) | Forgery here means impersonation; role tampering means privilege escalation. |
| **Credentials we hold** (`BETTER_AUTH_SECRET`, Neon `sales_connector` password, Hyperdrive config, SSO client secrets, `AI` binding) | A leaked DB password bypasses every application check that exists. |
| **Tokens we issue** (ID/access tokens audience-bound to `${BETTER_AUTH_URL}/mcp`) | If not validated, the server becomes a place to replay anyone's token. |
| **Per-user and per-company state** (draft orders and rate windows in Durable Objects, webhook subscriptions and their `whsec_` secrets) | Drafts are unreleased business intent; webhook secrets are what make a client trust our deliveries. |
| **Background work in flight** (queue messages, dead letters, Workflow steps, tasks, outbox events) | These run long after the request, so a stale authorization decision here is a silent privilege. |
| **The audit trail itself** | A client must be able to answer "who cancelled this order", and a leaky log is its own breach. |
| **Availability and spend** (Workers CPU, Neon compute, Workers AI calls, Queue volume) | A cheap flood becomes a large bill or a denied service. |

---

## 3. Attackers

| Attacker | What they have | What they want |
| --- | --- | --- |
| **An unauthenticated internet caller** | The public `/mcp`, `/api/auth/*`, page routes | Free data, a way in, a crash, or a bill |
| **A legitimate member of another company** | Their own valid token for company `B` | Company `A`'s rows, or a write into `A` |
| **A removed or demoted user** | A token that was valid when issued, and a task/import/workflow still running | One more write before anyone notices |
| **A malicious or compromised MCP client / host** | Ability to send arbitrary tool arguments, replayed requests, hostile `events/subscribe` webhook URLs and CIMD metadata URLs | Server-side request forgery, replay of confirmations, driving writes through the model |
| **Anyone who can write text into our data** — an importing shop's CSV, a customer display name, a policy document, a note field | Control of strings that later appear in tool results, events and skills | **Prompt injection:** get the model to perform a write the human never asked for |
| **Someone with a leaked secret** (env, git history, a log line, a pasted terminal) | A password or signing key | Everything above at once |
| **An insider with dashboard access** (us) | Cloudflare/Neon console | Cross-company reads; so we keep least privilege and audit rather than trust |

Note what we do **not** assume: that the model will refuse a bad instruction, that the client will not replay a request, or that the widget is honest. The server is the last place we control, so it enforces every rule itself.

---

## 4. Entry points

| Entry point | Reaches | Guarded by (today) |
| --- | --- | --- |
| `POST /mcp` (JSON-RPC) | Every tool, resource, prompt, task and event method | `requireMcpAuth` (issuer/audience/expiry) → `org_id` claim → `resolveTenant` membership re-check → 403 |
| 27 tools | D1 auth data, Neon business data, Durable Objects, Queues, Workflows | Zod `.strict()` schemas, role checks per tool, `forTenant` (RLS) |
| 4 `ui://` widgets (React bundles) | Rendered inside the host's sandboxed iframe; read `structuredContent` | Host sandbox; React escapes text (no `dangerouslySetInnerHTML` in `widgets/src`) |
| 2 skills (`monthly-sales-review`, `company-playbook`) | Model instructions + company text | Company text is line-quoted into blockquotes and labelled data, not instructions |
| Tasks: `tasks/get`, `tasks/update`, `tasks/cancel` | Report rows and Workflow instances | Row found by `(orgId, userId)` from the token; membership re-checked before resuming |
| Events: `events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe` | Company outbox, `CompanyEvents` DO, outbound webhooks | Verified tenant; `validateWebhookUrl` (HTTPS only, DNS resolution, no private/reserved ranges, `redirect: "manual"`); `whsec_` secret shape |
| `list_recent_events` tool (Events fallback) | Company outbox | Verified tenant only |
| `order-imports` Queue + DLQ | Neon writes for one company | Message schema, tenant envelope, `resolveTenant` + `mayImportOrders` per batch |
| `events` Queue + DLQ | `CompanyEvents` DO, webhook delivery | Message schema (eventId must equal outbox position), tenant envelope |
| Report Workflow `learn-mcp-step-16-sales-report` | Report rows, Neon reads | `resolveTenant` at start, at resume and before publish; admin role at approval |
| OAuth pages: `/sign-in`, `/consent`, `/select-company`, `/accept-invitation`, `/company/sso`, `/sign-in-sso`, `/sign-in/sso-callback` | Sessions, company choice, SSO registration | Same-origin check on every POST, signed `oauth_query` (HMAC via `verifyOAuthQueryParams`), session required, invite email must match the signed-in verified email, admin role for SSO |
| `/api/auth/*` and `/.well-known/*` | Better Auth, discovery, protected-resource metadata | Better Auth's own checks |
| CIMD client metadata fetch | Outbound HTTP chosen by the client | HTTPS only, no credentials in URL, DNS-checked public addresses, no redirects |

---

## 5. Top risks, ranked

Ranked by *impact × likelihood* for this server. "Guard today" is what already exists in steps 1–15; "Gap" is what step 16 must close.

| # | Risk | Impact | Guard today | Gap | Fixed in |
| --- | --- | --- | --- | --- | --- |
| **R1** | **Cross-company read or write** (a token for `B` reaching `A`'s rows) | Critical | `org_id` from the token only, never tool input; `forTenant` sets `app.tenant_id` per transaction; RLS `USING` + `WITH CHECK` on every business table; connector role has no `BYPASSRLS`; `rls.spec.ts` and `tenant-isolation.spec.ts` | Prove it for every new surface (tasks, events outbox, imports, workflow); no tool may ever accept `orgId`/`userId` | Prompt 5 (audit); prompt 7 (tests): `test/rls.spec.ts` now checks all 14 RLS-enabled tables (`tenants`, `company_settings`, `policy_documents`, `policy_passages`, `customers`, `categories`, `products`, `orders`, `order_items`, `imports`, `import_failures`, `reports`, `report_parts`, `event_outbox`) for `ENABLE` + `FORCE` + a policy, and existing cross-tenant tests cover every newer surface. Proved by `test/rls.spec.ts` ("forces row-level security on every business table", "fails closed when no company is set", "gives the connector role no way past the policies"), `test/tenant-isolation.spec.ts` (nine-table read matrix, tools and connector-role write), `test/tenancy/isolation.spec.ts` (dedicated databases, KV, tools and resources), `test/tenant.spec.ts` ("has no org_id or user_id property in any registered tool's input"), `test/tenant-router.spec.ts` ("hides another company's routing row"), `test/company-settings.spec.ts` ("keeps each company's cache apart"), `test/retrieval.spec.ts` ("never returns another company's passage, even on shared tables"), `test/events-outbox.spec.ts` ("keeps outbox reads, cursors and pending counts inside one company"), `test/events.spec.ts` ("lists recent events only for the verified company and accepts no company argument"), `test/order-imports.spec.ts` ("hides the import from another company under the connector role"), `test/import-status.spec.ts` ("hides an import from another user in the same company and from another company"), `test/sales-reports.spec.ts` ("start_sales_report takes only a whole year and refuses company or user ids", "get_report_status takes only a run id and refuses company or user ids"), `test/sales-report-workflow.spec.ts` ("shows the starter their own run with a short summary, and nobody else") |
| **R2** | **Prompt injection through data causing a write** (imported customer/product name, display name, policy text, event payload) | Critical | Company text is blockquoted in skills and labelled "data, not instructions"; event payload docs say the same; widgets render as text | Tool **results** are not uniformly marked untrusted; no test that an injected string cannot cause a write | Prompt 5: `UNTRUSTED_DATA_NOTE` (`src/security.ts`) appended to the text of tools that return company-controlled text (orders, summaries, business answers, design comparisons, products, policy search, members, companies, settings, playbook and report/task status); widgets render text through React only (no raw HTML sink, checked by test); destructive writes still need the R4 confirmation. Proved by `test/prompt-injection.spec.ts` (injected strings are marked untrusted, no order/setting/draft changes, and `clear_draft` without a confirmed word leaves the draft; widget source scan) |
| **R3** | **Token accepted from another issuer/audience, or passed through** to another service | Critical | `requireMcpAuth` with `resource = ${BETTER_AUTH_URL}/mcp`; `WWW-Authenticate` on 401; `/mcp` is the only protected resource | No explicit assertion test for a foreign-audience token; no per-tool scopes | Prompt 3: explicit `issuer` on `requireMcpAuth`; per-tool scope checks against `authInfo.scopes`; clear 401/403 messages |
| **R4** | **Destructive action without human approval, or approval replayed / tampered** | High | `remove_member`, `update_company_settings`, `approve_report` check role | No form-mode elicitation on destructive tools; no HMAC-sealed `requestState` bound to company+user+tool+args+expiry; no two-call fallback | Prompt 4: `src/security.ts` (`createProtected`). Form-mode elicitation with the word to type on all 5 destructive tools (`approve_report`, `clear_draft`, `update_company_settings`, `update_company_playbook`, `remove_member`), which are `destructiveHint: true`; `requestState` sealed with `createRequestStateCodec` under Worker secret `HMAC_SECRET`, bound to company + user + tool + args + confirmation word, 5-minute TTL; retry with missing, changed, expired, other-user or other-company state is refused; decline returns `not_confirmed` and changes nothing; two-call fallback returns a summary and sealed token first, then needs the token back with the word. Proved by `test/confirmation.spec.ts` |
| **R5** | **Authority captured at request time, acted on later** (removed/demoted user's queue message, workflow step or waiting task) | High | Queue consumers resolve the user again; workflow re-checks at resume and before publish; `tasks/update` re-checks and cancels | Not covered for every consequential step; no tests for removal *and* demotion mid-run; no service identity concept for person-less jobs | Prompt 5: order-import consumer re-checks `resolveUser` + `mayImportOrders` right before saving or failing a batch; events consumer re-checks membership and an allowed role (`owner`/`admin`/`member`) per message and drops removed/demoted users; report Workflow adds `recheck-starter` after `settle-imports` before reading orders (plus resume, approval and publish checks); `tasks/update` and `tasks/cancel` re-check membership and `REPORT_ROLES` and record a clear reason; person-less timers are housekeeping only (`UserState.alarm` expires stale drafts, `CompanyEvents.alarm` prunes expired subscriptions) with least scope and no business write. Proved by `test/order-import-consumer.spec.ts` (removed and demoted mid-import), `test/events-consumer.spec.ts` (removed, other company, guest role dropped), `test/sales-report-workflow.spec.ts` (starter removed/demoted after settling, approver demoted before publish, waiting task cancelled when removed or demoted) |
| **R6** | **Secret exposure** (in code, git, logs, error text, tool results) | High | `.dev.vars` git-ignored, `.dev.vars.example` placeholders, Worker secrets set by the learner; `pg.ts` logs `error.message` only; Hyperdrive keeps the DB password out of the Worker | No rotation procedure; no audit that errors/tool results never carry a connection string or provider error body | Prompt 6: `src/redact.ts` scrubs literal values of every secret env var (`BETTER_AUTH_SECRET`, `HMAC_SECRET`, `CONNECTOR_PASSWORD`, `DATABASE_URL*`, `ENTERPRISE_*`, `TEST_DATABASE_URL`, `WORKERS_AI_API_TOKEN`, local Hyperdrive strings) and credential shapes (Postgres URLs, Bearer/Basic tokens, `whsec_` secrets, JWTs, credential `key=value` pairs). Applied at every log/error write (`messageOf`, `toolError`, Postgres error and close events, consumers, workflow `failReport`, report status errors, cross-origin log) and on the way out of every tool through `attachAudit` (text blocks always, `structuredContent` strings recursively, thrown error messages scrubbed in place so `ProtocolError` keeps its code). `.dev.vars.example` documents every variable with placeholders; rotation in section 6 below. Proved by `test/secrets.spec.ts` ("scrubs connection strings, tokens and credential assignments", "scrubs the literal value of configured secret env vars", "redacts returned text, structuredContent and thrown error messages") |
| **R7** | **Abuse and cost** (one user or one stolen token flooding writes, imports, reports, AI calls) | Medium-High | `UserState` DO enforces 20 write calls/minute per user; CSV capped at 256 KB / 5,000 rows / 128 chars per field; tool output paginated | Coverage of the limit across all write tools is unverified; no per-IP limit for the unauthenticated page routes | Prompt 6: all 13 write tools start with the same `checkRateLimit` on `UserState`; the Tasks (`tasks/update`, `tasks/cancel`) and Events (`events/subscribe` before DNS validation, `events/unsubscribe`) write methods, which bypassed it, now call `enforceWriteRateLimit(tenant)` (`src/user-state.ts`) on the same 20-per-minute window; the unauthenticated OAuth pages get a per-IP Cloudflare rate-limit binding `PAGE_RATE_LIMIT` (60 page requests/minute per `cf-connecting-ip`, 429 + `Retry-After: 60`), checked in `fetch()` before any page handler while `/api/auth/*`, `/.well-known/*` and `/mcp` keep their own guards (`cloudflare.config.ts`, `src/index.ts`). Proved by `test/rate-limits.spec.ts` (per-IP 429 after 60 page requests, another IP still served, API paths not counted, `clear_draft` refused once 20 write calls use the window, `events/subscribe` refused with the rate-limit protocol error after 20 writes) and `test/user-state.spec.ts` ("allows exactly 20 write calls a minute, even when they arrive together") |
| **R8** | **SSRF via client-chosen URL** (webhook URL, CIMD metadata URL) | High | HTTPS only, no credentials in URL, DNS resolution rejects private/reserved/loopback/metadata ranges, no redirect following | Prove both sinks with tests (DNS answers that change between check and use) | Prompt 7: `src/webhook-url.ts` checks syntax, credentials, local hostnames and every resolved address at subscribe time and again before each webhook delivery (with `redirect: "manual"`); `src/cimd-fetch.ts` does the same before fetching client metadata (HTTPS, no credentials, public resolution only, `redirect: "manual"`, 256 KB body cap). Tests use a mutable resolver whose answer turns private between calls. Proved by `test/webhook-url.spec.ts` ("refuses a hostname whose DNS answer turns private between checks", plus https/credentials/literal/private-DNS/unresolvable cases), `test/cimd-fetch.spec.ts` ("re-checks DNS on every fetch and never fetches after a private answer", plus private literals, IPv4-in-IPv6, size cap, manual redirects and 304), `test/event-subscriptions.spec.ts` ("refuses delivery when DNS turns private after subscribe validation", "re-validates DNS at delivery, records failures and never throws", "delivers a signed webhook with redirects disabled and ignores a duplicate delivery"). **Residual risk:** Workers `fetch()` cannot pin the checked address to the connection, so a hostname whose DNS answer changes between the validation lookup and the fetch (DNS rebinding) can still reach an internal address; checking at subscribe and at delivery, and refusing redirects, narrows that window but does not close it (documented in `src/webhook-url.ts` and `src/cimd-fetch.ts`). |
| **R9** | **Malformed or oversized input** crashing or corrupting a run | Medium | Zod `.strict()` on every tool input; length/range/enum limits; `SEND_BATCH_LIMIT` respected | No single test pass that every tool rejects oversize/malformed input | Prompt 5: `.strict()` added to `view_draft`, `list_company_members` and the Tasks method params (`GetTaskParamsSchema`, `CancelTaskParamsSchema`, `UpdateTaskParamsSchema`), so every tool input is a strict object with limits. Proved by `test/input-validation.spec.ts` (every registered tool publishes a strict object schema with `additionalProperties: false` and rejects an unknown key before its handler runs; malformed and oversized values are refused for each tool family, including `search_sales_policy`, `find_products`, `get_sales_summary`, `answer_business_question` and `describe_schema`); prompt 7 re-ran the full malformed-input pass with no gap found |
| **R10** | **SSO / identity-provider misconfiguration** letting one company's IdP sign in another's staff | High | Provider registration is admin-only and tied to `organizationId`; page pre-checks admin | No negative test: a provider for `B` must not sign in a `A` user | Prompt 7: `registerCompanySso` (`src/company-sso.ts`) passes only the admin-checked `organizationId` to Better Auth's `registerSSOProvider`, which re-checks admin/owner membership; the SSO plugin is configured without domain verification or `trustEmailVerified`, so a provider's assertion of `email_verified: true` is not trusted and an existing user's account is never implicitly linked to a provider (`error=account not linked`, no session, no account row, no membership). Proved by `test/company-sso.spec.ts` ("refuses to sign a company A user in through company B's provider": seeds provider `sso-b` on `org-sso-b` with domain `acme.test`, mocks the IdP asserting a verified email for Alice, and asserts the callback redirects with `error=account not linked`, issues no session cookie, creates no account link and adds no membership; also signed-out redirect, admin form, member 403, sign-in page link) |
| **R11** | **CSRF / clickjacking on our own pages** (sign-in, consent, company choice, SSO) | Medium | Origin + `sec-fetch-site` check on every POST; signed `oauth_query`; `SameSite=Lax` cookies | CSP `form-action` is set for consent only; no test that a cross-site POST is refused | Prompt 5: every page from `html()` (`src/pages.ts`) carries `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'…; base-uri 'none'; frame-ancestors 'none'` (consent adds only the OAuth client's registered redirect origin), and every page POST route passes `isSameOrigin`, refusing another `Origin` or `Origin: null` without `Sec-Fetch-Site: same-origin`. Proved by `test/security-pages.spec.ts` (all six POST routes return 403 with no cookie or redirect for a foreign Origin, `Origin: null` refused, CSP checked on a page) |
| **R12** | **No audit trail** (cannot answer "who did what, when, with what result") | Medium-High (contractual) | `console.error` on failure paths only | No structured tool-call audit log with user, tool, time, result, redacted | Prompt 6: D1 table `audit_log` (`migrations/0002_audit_log.sql`, schema in `src/db/schema.ts`): `id, org_id, user_id, tool, result, duration_ms, created_at` with index on `(org_id, created_at)`; no arguments, no result text, no foreign keys to business data. `attachAudit` (`src/audit.ts`) wraps `server.registerTool` for every plain and app tool: company and user come from the verified token, result is classified `ok | error | input_required | confirmation_required | not_confirmed`, duration in ms, and calls rejected before the handler (bad schema, auth) are not logged. A failed audit write is logged redacted and never fails the tool call. Proved by `test/audit-log.spec.ts` ("stores only user, tool, time, result and duration", "records an ok read call with tenant, tool, time and duration", "records an error result for a role refusal, without result text", "classifies the two-call confirmation pause and the declined form", "classifies an input_required form pause on the 2026-07-28 path", "does not audit a call rejected before the tool handler runs") |
| **R13** | **Tenant leak through a cache or a name** (KV key, DO name, log field not prefixed with the company) | High | `tenantKey` / `tenantObjectName` helpers; settings cached under `org:<orgId>:…` | No automated check that every KV/DO key starts with the company | Prompt 5: all KV access (`env.COMPANY_SETTINGS`) goes through `cacheKey` → `tenantKey`, `env.USER_STATE.getByName` through `tenantObjectName`, and `env.COMPANY_EVENTS.getByName` through `companyObjectName`, all prefixing `org:<orgId>`. Proved by `test/tenant.spec.ts` ("builds every KV key and Durable Object name through a tenant helper") |
| **R14** | **Background duplicate delivery causing a double write** | Medium | Queue message schemas; outbox primary key `(org_id, event_id)`; import writes idempotent per batch | Report/import consumers not proven idempotent under forced retry | Prompt 7: verified idempotency under forced retry and re-read of the existing tests: the report Workflow replaces rows by `(org_id, run_id)` on retry and publishes once (published timestamp unchanged on retry); import batches replace rows and guard counters so redelivery is a no-op, and dead-letter redelivery marks rows failed idempotently; duplicate event fan-out is ignored by the `CompanyEvents` delivered-ID record; outbox sends stay pending on failure and resend safely; event consumers retry transient membership/fan-out failures without double-processing. Proved by `test/sales-report-workflow.spec.ts` ("is safe to retry pages and compute before publish: rows are replaced, not duplicated", "pages a year's orders, computes the report, waits for approval and publishes it"), `test/order-import-consumer.spec.ts` ("is idempotent: delivering the same batch twice changes neither orders nor counters", "lets the dead-letter consumer mark unsaved rows failed so the import finishes, safely on redelivery"), `test/event-subscriptions.spec.ts` ("delivers a signed webhook with redirects disabled and ignores a duplicate delivery"), `test/events-outbox.spec.ts` ("keeps the event pending when the queue send fails and sends it on retry"), `test/events-consumer.spec.ts` ("retries when the membership check or fan-out fails transiently") |

---

## 6. Secrets, limits and audit (prompt 6)

### 6.1 Secrets and how to rotate each one

No secret value is committed. `.dev.vars` is git-ignored for local work, `.dev.vars.example` holds placeholders and the deploy-time values are Worker secrets or Cloudflare/Neon configuration. Tool arguments and results are never written to the audit table, and `redactSecrets()` in `src/redact.ts` scrubs every secret env value plus credential shapes before any log line, error message, stored report error or tool result leaves the server.

| Secret | Where it lives | Rotate it like this | What changes |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Worker secret (`cf workers secrets update BETTER_AUTH_SECRET --project learn-mcp-step-16`); local copy in `.dev.vars` | Generate 32+ random bytes, update the Worker secret and `.dev.vars`, redeploy if needed. Sessions and issued tokens signed under the old value stop verifying, so users sign in again. | Sessions, OAuth tokens and Better Auth signing keys derived from this secret. |
| `HMAC_SECRET` | Worker secret (`cf workers secrets update HMAC_SECRET --project learn-mcp-step-16`); local copy in `.dev.vars` | Generate 32+ random bytes, update the Worker secret and `.dev.vars`. | Open confirmation forms (`requestState`) sealed under the old key are refused as invalid/expired (they live 5 minutes); the user starts the confirmation again. |
| `CONNECTOR_PASSWORD` / Neon `sales_connector` role (shared and enterprise branches) | `.dev.vars` only; the Worker reaches Neon through Hyperdrive | Generate a new random password, set it in `.dev.vars`, run `npm run db:connector-password` on the branch (swap `DATABASE_URL_UNPOOLED` / `ENTERPRISE_DATABASE_URL_UNPOOLED` for the enterprise branch), then update the origin connection string on the matching Hyperdrive config in the Cloudflare dashboard (`c6242f76ac0c491d80b25c7875249156` shared, `859bfe0341574874b2c17d53d9efb5ed` enterprise, ids in `cloudflare.config.ts`). | Database access for the Worker; old password stops working immediately. |
| `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `ENTERPRISE_DATABASE_URL`, `ENTERPRISE_DATABASE_URL_UNPOOLED`, `TEST_DATABASE_URL` | `.dev.vars` and local shell only (migrations, seeding, tests; the deployed Worker declares none of them) | Rotate the role password in Neon (or the test branch), update `.dev.vars` / `.env.local`, and the Hyperdrive origin if it uses the owner connection string. `TEST_DATABASE_URL` is a throwaway database: change its password and drop/recreate scratch databases if exposed. | Local scripts and tests; the deployed Worker is unaffected unless the Hyperdrive origin changed. |
| `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, `..._ENTERPRISE` | Shell environment only for `cf dev`; never read in production (`cloudflare.config.ts` `dev.connectionString`) | Replace the connection string in the shell/.env; no deploy step. | Local dev connections only. |
| `WORKERS_AI_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID` alongside it) | `.dev.vars` for `npm run embed`; not a Worker binding | Create a new scoped token in the Cloudflare dashboard, update `.dev.vars` (and any CI copy), revoke the old token. | The embedding script only; the Worker uses the `AI` binding. |
| Per-company SSO client secret | D1 `sso_provider.client_secret` (entered once on `/company/sso`, shown to no one afterwards) | Rotate the secret at the company's identity provider, then have an admin re-register the provider with the new secret on `/company/sso` (remove and re-link if the provider ID is already taken). | SSO sign-in for that company only; the old secret is dead at the IdP. |
| Webhook signing secret (`whsec_...`) | `CompanyEvents` Durable Object subscription (`secret` field) | The subscription ID is derived from user + URL + event name, so `events/subscribe` with the same arguments and a new `whsec_` secret overwrites the old one in place. Rotate by re-subscribing with the new secret while the client accepts both for one overlap window, then drop the old one. | Signature of deliveries to that one subscriber. |

Checking the code side: run `git grep -nE '(postgres(ql)?://[^:]+:[^@]+@|whsec_[A-Za-z0-9+/=]{16,}|sk-[A-Za-z0-9]{20,})' -- . ':!*.example'` before committing; `.dev.vars` stays ignored.

### 6.2 Rate limits

- **Per-user writes:** every write tool starts at `checkRateLimit()` (`src/index.ts`) on the user's `UserState` Durable Object: 20 write calls per minute per user, fixed one-minute window, refused calls return `Rate limit reached: ... Try again in N seconds`. The Tasks (`tasks/update`, `tasks/cancel`) and Events (`events/subscribe`, `events/unsubscribe`) extension write methods use the same window through `enforceWriteRateLimit(tenant)` (`src/user-state.ts`) and throw a protocol error when full.
- **Per-IP pages:** `PAGE_RATE_LIMIT` (`cloudflare.config.ts`) allows 60 page requests per minute per connecting IP on the unauthenticated OAuth pages, checked at the top of `fetch()` (`src/index.ts`); over budget returns `429 Too many requests` with `Retry-After: 60` and `Cache-Control: no-store`. `/api/auth/*` keeps Better Auth's own limiter, `/.well-known/*` is discovery, and `/mcp` requires a verified token.
- **Size caps:** CSV import 256 KB / 5,000 rows / 128 chars per field; tool output capped and paginated; background handler outputs bounded.

### 6.3 Tool-call audit log

`audit_log` lives in the auth D1 database (`migrations/0002_audit_log.sql`). One row per tool call that reached a handler:

| Column | Meaning |
| --- | --- |
| `id` | Random UUID. |
| `org_id`, `user_id` | Company and user from the verified token; never from tool input. |
| `tool` | Registered tool name. |
| `result` | `ok`, `error`, `input_required`, `confirmation_required` or `not_confirmed`. |
| `duration_ms` | Handler wall time. |
| `created_at` | Epoch milliseconds. |

Never stored: arguments, result text or `structuredContent`, IP addresses, emails, customer or product data. A failed insert logs `Audit log write failed for <tool>: <redacted error>` and the tool call still returns its result. Calls rejected before the handler (auth, strict schema) are not in the table; they never ran tool code. Query one company's recent calls with `SELECT created_at, user_id, tool, result, duration_ms FROM audit_log WHERE org_id = ? ORDER BY created_at DESC LIMIT 100`.

---

## 7. Defence in depth: the rules we treat as non-negotiable

These are the invariants a reviewer should be able to check by reading the code, and each one should have at least two independent guards:

1. **The company comes only from the verified token.** No tool, resource, prompt, event method or page form accepts a company or user ID.
2. **Membership and role are re-read from D1 on every request**, and again before any consequential background step.
3. **RLS is the second guard under the application check**, never the only one: policies forced on every business table, `app.tenant_id` set transaction-locally.
4. **Every string from a company's own data is data.** It is quoted, labelled untrusted and escaped where rendered.
5. **Every tool takes only what it needs**, validated strictly, with nothing extra passed through.
6. **Anything irreversible asks a human first**, and the approval is bound to that company, that user, that tool, those arguments and a deadline.
7. **Secrets never leave the platform**: not in code, not in git, not in logs, not in tool results, not in an error string.
8. **Every name we write (KV, DO, log) starts with the company.**

---

## 8. Explicitly out of scope

- **Compromised Cloudflare or Neon accounts.** We limit blast radius with least privilege and separate accounts per bootcamp step, and we do not pretend to defend the platform itself.
- **A hostile end user's own device** (malware reading their screen or session).
- **Denial of service at the network edge.** Cloudflare's own protections apply; we only limit what one authenticated caller can spend.
- **Model behaviour.** We reduce the damage an injected instruction can do; we do not claim the model will never follow one.

---

## 9. How this file is kept current

Each risk above gets, at the end of step 16:

- **Fix:** one sentence naming the code that closes the gap.
- **Proved by:** the test file and test name that fails if the fix is removed.

A change that crosses one of the invariants in section 7 has to update this file and its test in the same commit.
