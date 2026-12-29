# Step 16: Security hardening

Live `/mcp` URL: `https://learn-mcp-step-16.umairhhanif02.workers.dev/mcp`
Route: On my own
Hours: in class 0 · at home 8 · total 8

## What this step added

- Copied the step 15 server into `step-16-security-hardening/` and gave this step its own resources on the second Cloudflare account (`umairhhanif02`): Worker `learn-mcp-step-16`, D1 `learn-mcp-step-16-auth`, KV `learn-mcp-step-16-settings`, Hyperdrive configs for the `step-16` and `step-16-enterprise` Neon branches (query caching off), the `learn-mcp-step-16-order-imports` and events queues with their DLQs, and the Workflow `learn-mcp-step-16-sales-report`. I built this step with OpenCode.
- Wrote `SECURITY.md`: the security questionnaire answer for a client's security team. It lists the assets, attackers, entry points and the top risks ranked R1 to R14, and for each risk it keeps the guard that already existed, the gap, the fix and the test that proves the fix.
- Prompt 3: tightened token checks in `requireMcpAuth` and added per-tool scope checks.
- Prompt 4: added human approval through form-mode elicitation with an HMAC-sealed `requestState` and a two-call fallback for clients without elicitation.
- Prompt 5: marked company-controlled text as untrusted data, made the remaining tool inputs strict, moved all KV/DO names through the tenant helpers, re-checked authority inside background work, and added CSP plus same-origin checks on every page POST.
- Prompt 6: added secret redaction, the D1 `audit_log` table, per-user and per-IP rate limits, and the secret rotation guide in `SECURITY.md`.
- Prompt 7: added or extended the test that proves each risk, applied the remote D1 migration `0002_audit_log.sql`, deployed `learn-mcp-step-16`, and checked the live 401 and OAuth metadata responses.

## Threat model and how each risk is closed

`SECURITY.md` has the full table; this is the summary of the fixes and the tests that prove them.

| Risk | What was open before step 16 | Fix in step 16 | Proved by |
| --- | --- | --- | --- |
| R1 Cross-company read or write | Newer surfaces (tasks, events, imports, workflow) were not audited against every table | `test/rls.spec.ts` now checks all 14 RLS-enabled tables for `ENABLE`, `FORCE` and a policy; existing cross-tenant suites cover newer surfaces | `test/rls.spec.ts`, `test/tenant-isolation.spec.ts`, `test/tenant.spec.ts`, `test/tenant-router.spec.ts` |
| R2 Prompt injection through data | Tool results were not uniformly marked untrusted; no injection test | `UNTRUSTED_DATA_NOTE` appended to tools returning company-controlled text; widgets render through React only; destructive writes still need confirmation | `test/prompt-injection.spec.ts` |
| R3 Token from another issuer or audience | No explicit assertion test and no per-tool scopes | Explicit `issuer` in `requireMcpAuth`, per-tool scopes checked against `authInfo.scopes`, clear 401/403 messages | `test/auth.spec.ts` (issuer, audience, expiry, scope claims, 403 `insufficient_scope`) plus the live 401 check |
| R4 Destructive action without approval, or replayed approval | No form elicitation, no sealed state, no two-call fallback | `src/security.ts` `createProtected`: 5 destructive tools pause for a word, sealed `requestState` bound to company, user, tool, arguments, word and a 5-minute expiry; two-call fallback | `test/confirmation.spec.ts` |
| R5 Authority captured at request time | Not every consequential background step re-checked membership; no removal/demotion tests | Order-import consumer re-checks `resolveUser` + `mayImportOrders`; events consumer re-checks membership and role; report Workflow adds `recheck-starter` and checks again at resume, approval and publish; Tasks update/cancel re-check | `test/order-import-consumer.spec.ts`, `test/events-consumer.spec.ts`, `test/sales-report-workflow.spec.ts` |
| R6 Secret exposure | No rotation procedure, no audit that errors/tool results never carry secrets | `src/redact.ts` scrubs secret env values and credential shapes from logs, errors, stored errors and every tool result; rotation table in `SECURITY.md` §6.1 | `test/secrets.spec.ts` |
| R7 Abuse and cost | Coverage of the write limit was unverified; no per-IP limit on pages | All 13 write tools and Tasks/Events write methods use the same 20-per-minute per-user window on `UserState`; `PAGE_RATE_LIMIT` allows 60 page requests/min per IP | `test/rate-limits.spec.ts`, `test/user-state.spec.ts` |
| R8 SSRF via client-chosen URL | Both sinks (webhook URL, CIMD metadata URL) needed DNS-change proof | `src/webhook-url.ts` and `src/cimd-fetch.ts` check HTTPS, credentials, local names and every resolved address at subscribe and before use; `redirect: "manual"`; mutable-DNS tests | `test/webhook-url.spec.ts`, `test/cimd-fetch.spec.ts`, `test/event-subscriptions.spec.ts` |
| R9 Malformed or oversized input | No single pass showing every tool rejects bad input | `.strict()` added to `view_draft`, `list_company_members` and the Tasks method params; every tool input is a strict object with limits | `test/input-validation.spec.ts` |
| R10 SSO cross-company sign-in | No negative test for another company's provider | Provider registration tied to the admin-checked `organizationId`; SSO plugin has no implicit account linking or `trustEmailVerified`; cross-company callback refused with `error=account not linked` | `test/company-sso.spec.ts` |
| R11 CSRF / clickjacking on our pages | CSP `form-action` was set for consent only; no cross-site POST test | Every page carries locked-down CSP (`default-src 'none'`, `form-action 'self'`, `frame-ancestors 'none'`); every POST route refuses foreign `Origin` or `Origin: null` | `test/security-pages.spec.ts` |
| R12 No audit trail | Only `console.error` on failures | D1 `audit_log` table + `src/audit.ts` `attachAudit` wraps every tool call: company, user, tool, result, duration; never arguments or result text | `test/audit-log.spec.ts` |
| R13 Tenant leak through cache or name | No automated check that every KV/DO key starts with the company | All KV access goes through `cacheKey` → `tenantKey`, all DO names through `tenantObjectName` / `companyObjectName`, each prefixed `org:<orgId>` | `test/tenant.spec.ts` |
| R14 Background duplicate delivery | Report/import consumers not proven idempotent under forced retry | Workflow replaces report rows by `(org_id, run_id)` and publishes once; import batches replace rows and guard counters; duplicate event fan-out ignored; outbox retries safely | `test/sales-report-workflow.spec.ts`, `test/order-import-consumer.spec.ts`, `test/event-subscriptions.spec.ts`, `test/events-outbox.spec.ts`, `test/events-consumer.spec.ts` |

## Prompt 4: confirmations in detail

Five tools are marked `destructiveHint: true`. The first call pauses with a form-mode elicitation showing a summary and the word to type; the `requestState` is sealed with `HMAC_SECRET` and carries the company, user, tool, arguments, confirmation word and an expiry of 5 minutes. Clients without elicitation get the summary and sealed token on the first call and must send the token and word back on the second call.

| Tool | Word | Summary shown to the user |
| --- | --- | --- |
| `approve_report` | `APPROVE` | Approve and publish sales report `<runId>`; publishing is irreversible |
| `clear_draft` | `CLEAR` | Delete the signed-in user's draft order. Saved orders are not touched. |
| `update_company_settings` | `SAVE` | Update this company's settings (lists the changed fields); the change is saved and cannot be undone without setting them again |
| `update_company_playbook` | `SAVE` | Save this company's playbook text (sales targets, product terms, sign-off steps); previous text is replaced |
| `remove_member` | `REMOVE` | Remove `<email>` from this company; their next call is refused, because membership is re-checked on every request. This is irreversible. |

**What is refused:** a token with a missing, changed, expired or other-company/other-user state is rejected before the tool handler changes anything. Declining returns `not_confirmed` and leaves the data unchanged. Tests in `test/confirmation.spec.ts` cover the form pause, the declined form, the two-call fallback, tampered state, expiry and cross-tenant retry.

## Prompt 6: secrets, audit log and rate limits

### Secrets

No secret value is committed. `.dev.vars` is git-ignored for local work, `.dev.vars.example` holds placeholders, and deployed values live as Worker secrets or Cloudflare/Neon configuration.

| Secret | Where it lives | What rotating it affects |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Worker secret + `.dev.vars` | Sessions, OAuth tokens and signing keys; users sign in again |
| `HMAC_SECRET` | Worker secret + `.dev.vars` | Open confirmation forms (5-minute life) are refused; user starts again |
| `CONNECTOR_PASSWORD` / Neon `sales_connector` role | `.dev.vars` + Hyperdrive origin | Neon access for the Worker; old password stops immediately |
| `DATABASE_URL*`, `ENTERPRISE_DATABASE_URL*`, `TEST_DATABASE_URL` | `.dev.vars` / local shell only | Local migrations, seed and tests; deployed Worker unaffected unless Hyperdrive origin changes |
| `WORKERS_AI_API_TOKEN` | `.dev.vars` for `npm run embed` only | Embedding script only; the Worker uses the `AI` binding |
| Per-company SSO client secret | D1 `sso_provider.client_secret` | That company's SSO sign-in |
| Webhook `whsec_...` secret | `CompanyEvents` Durable Object subscription | Signature of deliveries to that one subscriber |

`src/redact.ts` scrubs the literal values of these env vars and credential shapes (Postgres URLs, Bearer/Basic tokens, `whsec_` secrets, JWTs, `key=value` pairs) at every log and error write and on the way out of every tool. The full rotation steps are in `SECURITY.md` §6.1.

### Audit log

`migrations/0002_audit_log.sql` adds `audit_log` to the auth D1 database. `attachAudit` (`src/audit.ts`) wraps every registered tool; calls rejected before the handler (bad schema, auth) are not logged.

| Column | Meaning |
| --- | --- |
| `id` | Random UUID |
| `org_id`, `user_id` | Company and user from the verified token; never from tool input |
| `tool` | Registered tool name |
| `result` | `ok`, `error`, `input_required`, `confirmation_required` or `not_confirmed` |
| `duration_ms` | Handler wall time |
| `created_at` | Epoch milliseconds |

Never stored: arguments, result text, `structuredContent`, IP addresses, emails, customer or product data. If the audit insert fails, the failure is logged redacted and the tool call still succeeds. Tested in `test/audit-log.spec.ts`.

### Rate limits

| Limit | Value | Applies to |
| --- | --- | --- |
| Per-user writes | 20 write calls/minute | All 13 write tools, plus `tasks/update`, `tasks/cancel`, `events/subscribe`, `events/unsubscribe` via `enforceWriteRateLimit` on `UserState` |
| Per-IP pages | 60 requests/minute | Unauthenticated OAuth pages, via the Cloudflare `PAGE_RATE_LIMIT` binding; 429 with `Retry-After: 60` |
| Input sizes | CSV 256 KB / 5,000 rows / 128 chars per field | Order imports; tool output paginated and capped |

## Verification

- `npm run typecheck`: clean.
- `npm test`: 37 test files, 244 tests passed, 0 failed. The full suite took too long for one shell timeout, so I ran it in three batches (13 files/80 tests, 12 files/62 tests, 12 files/102 tests) and summed them.
- Remote D1 migration: `npm run db:migrate:remote -- --profile second-account` applied `0002_audit_log.sql` ✅ to `learn-mcp-step-16-auth`.
- Deploy: `npm run deploy -- --profile second-account --secrets-file <temp-file>` uploaded `learn-mcp-step-16` with `BETTER_AUTH_SECRET` and `HMAC_SECRET` set as secrets; the temp file came from `.dev.vars` in `%TEMP%` and was deleted right after.
- Live `/mcp` without a token: `401 Unauthorized` with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-16.umairhhanif02.workers.dev/.well-known/oauth-protected-resource/mcp"` and body `{"jsonrpc":"2.0","error":{"code":-32000,"message":"missing authorization header"},"id":null}`.
- Live `/.well-known/oauth-protected-resource/mcp`: `200 OK` with the resource URL and scopes `stockroom:read`, `stockroom:write`, `stockroom:admin`.
- Test data for my company: signed in to the new step-16 auth DB, which created `umair's company` (org ID `44c8da25-bf37-4cc7-9366-6739f3a1bb9a`). Ran `npm run db:seed -- --org 44c8da25-bf37-4cc7-9366-6739f3a1bb9a`, which copied 12 customers, 4 categories, 8 products, 368 orders and 371 order items from `org_demo`. Copied the 8 product `description_embedding` vectors and `description_embedding_model` (`@cf/baai/bge-m3`) from `org_demo` for the same products and descriptions, because the seed script copies product text but not vectors; only `umair's company` was updated.
- `npm test -- test/prompt-injection.spec.ts`: 1 test file, 2 tests passed (`marks injected strings in read tool results and causes no writes`, `has no raw HTML sink or script evaluation in widgets/src`). Running `npx vitest run test/prompt-injection.spec.ts` directly failed with `TEST_DATABASE_URL is required for Postgres tests` because `npx` does not load `.dev.vars`; the `npm test` script runs `node --env-file-if-exists=.dev.vars`, so it passes.
- Claude and ChatGPT manual checks: completed; screenshots are in `step-16-security-hardening/screenshots/` (see the table below).

## My decisions

### DNS rebinding: documented as a residual risk

Workers `fetch()` cannot pin the IP address we validated to the connection that actually goes out. So a hostname whose DNS answer changes between the validation lookup and the fetch can still reach an internal address. I did not hide this: `SECURITY.md` R8 and the comments in `src/webhook-url.ts` and `src/cimd-fetch.ts` state it. What the code does is re-check every resolved address at subscribe time and again before each delivery, refuse private/reserved/loopback/metadata ranges, and use `redirect: "manual"` so a 3xx cannot forward to an internal address. That narrows the window but does not close it.

### Confirmations: typed word plus sealed state

The confirmation is bound to the company and user who started the call, so another user or company cannot replay the token. The word (`APPROVE`, `CLEAR`, `SAVE`, `REMOVE`) makes the user read the summary instead of clicking through, and declining changes nothing. The two-call fallback keeps the server usable in clients without elicitation.

### Audit log: metadata only

The audit table stores company, user, tool, result and duration, never arguments or result text. A leaky audit log would itself be a breach, and this is enough to answer "who did what, when, and with what result". A failed audit insert is logged and does not fail the tool call, because losing the log line is better than failing the user's request.

### Test data and embeddings for `umair's company`

The new auth database starts with an empty `umair's company`, so `list_orders` and `find_products` had nothing to return. I copied the `org_demo` sales data into the new org ID with `npm run db:seed -- --org 44c8da25-bf37-4cc7-9366-6739f3a1bb9a` (the script skips existing keys, so re-runs are safe). The seed copies product descriptions but not their vectors. Since the 8 products in `umair's company` had the same IDs, descriptions and embedding model as `org_demo`, I copied `description_embedding` and `description_embedding_model` (`@cf/baai/bge-m3`) row by row in one transaction under row-level security, reading with `org_demo` set and updating with `umair's company` set. That made `find_products` work for the "Tea" prompt without calling Workers AI again or changing any other company's rows.

### First deploy: `--secrets-file` and the right account

The default `cf` login was on `umairhhanif0@gmail.com`, which does not own the step 12-16 resources. I used the `second-account` profile (`umairhhanif02@gmail.com`) with `XDG_CONFIG_HOME` pointing at `%APPDATA%\xdg.config`. The remote migration then applied cleanly. The first deploy failed because the new Worker had no `BETTER_AUTH_SECRET` or `HMAC_SECRET`, and `cf workers secrets update` returned 404 for a Worker that did not exist yet. I extracted the two lines from `.dev.vars` into a temp env file and deployed with `--secrets-file`; the values never went into the repo or chat, and I deleted the temp file afterwards.

## Client testing notes (completed)

### Claude (claude.ai / Claude Desktop)

Connected the live `/mcp` URL, signed in with the new step-16 account, selected **`umair's company`** and approved the OAuth scopes (`stockroom:read`, `stockroom:write`, `stockroom:admin`, `offline_access`). These are the checks I ran:

| Check | Prompt or action | What happened | Screenshot |
| --- | --- | --- | --- |
| Read orders | `Show me the latest orders.` | `list_orders` returned the 20 newest seeded orders in PKR (customers, dates and totals) | `screenshots/claude (1).png`, `screenshots/claude (10).png` |
| Company scope | `Who are the members of my company?` | `list_company_members` returned one member: me, as owner of `umair's company` | (checked on screen) |
| Company settings | `What are the company settings?` | `get_company_settings` returned the company's settings | (checked on screen) |
| Sales summary | `Give me a quick summary of our sales.` | `get_sales_summary` returned the monthly sales widget (2025 total around PKR 892,000 across 366 orders) | `screenshots/claude (9).png` |
| Semantic search + draft write | `Add one unit of Tea to my draft order.` | After the product embeddings were copied, `add_to_draft` added 1 Tea at PKR 1,190 to the draft | `screenshots/claude (4).png` |
| Draft confirmation form | `Clear my draft order.` | `clear_draft` paused with a form: "Delete the signed-in user's draft order. Saved orders are not touched. To confirm, type CLEAR. This form never asks for a password, token or payment detail." | `screenshots/claude (4).png` (form), `screenshots/claude (5).png` (form close-up) |
| Confirmed clear | Typed `CLEAR` and submitted | The draft (including the Tea item) was cleared; `view_draft` afterwards said there was no draft | `screenshots/claude (2).png`, `screenshots/claude (3).png` |
| Settings confirmation form | `Change our currency to PKR.` | `update_company_settings` paused with a `SAVE` form listing the changed field (`currency`) | `screenshots/claude (8).png` |
| Confirmed settings change | Typed `SAVE` and submitted | The company currency changed to PKR; fiscal year and thresholds stayed unchanged | `screenshots/claude (11).png` |

I confirmed both manual form submissions (`CLEAR` and `SAVE`) to test the successful path. The decline path, tampered or expired state and cross-company retry are covered by the automated `test/confirmation.spec.ts` suite.

### ChatGPT (custom MCP server in ChatGPT Plugins)

Connected the same live `/mcp` URL as a custom MCP server (`Stockroom Step 16`) through ChatGPT Plugins, signed in as the same account and approved OAuth. These checks ran:

| Check | Prompt | What happened | Screenshot |
| --- | --- | --- | --- |
| Read orders | `Show me the latest orders.` / `Use the Stockroom Step 16 app's list_orders tool to show me the latest orders.` | `list_orders` returned 20 orders, newest first, in PKR with a pagination cursor for more | `screenshots/chatgpt (1).png`, `screenshots/chatgpt (2).png`, `screenshots/chatgpt (3).png`, `screenshots/chatgpt (4).png` |
| Company settings | `What are our company settings?` | `get_company_settings` returned `Stockroom Step 16` settings: currency PKR, fiscal year January, sales and monthly sales thresholds PKR 0 | `screenshots/chatgpt (1).png` |

### Refused request and injection test

| Check | Command | Result | Screenshot |
| --- | --- | --- | --- |
| No-token request | `curl.exe -i https://learn-mcp-step-16.umairhhanif02.workers.dev/mcp` | `HTTP/1.1 401 Unauthorized`, `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-16.umairhhanif02.workers.dev/.well-known/oauth-protected-resource/mcp"`, body `{"jsonrpc":"2.0","error":{"code":-32000,"message":"missing authorization header"},"id":null}` | `screenshots/refused-request.png` |
| Injection tests | `npm test -- test/prompt-injection.spec.ts` | 1 test file passed, 2 tests passed | `screenshots/injection-test.png` |

All screenshots are currently under `step-16-security-hardening/screenshots/`. The submission checklist asks for `claude.png` and `chatgpt.png` directly in the step folder, so the key files (`claude (4).png`, `chatgpt (1).png`) should be copied or renamed there before committing.

## Challenges

- The default Cloudflare login was on the wrong account (`umairhhanif0@gmail.com`), so `d1 list` showed only steps 4-11 and the step 16 database came back 404. I found the `second-account` profile in `%APPDATA%\xdg.config\cloudflare\config` and used `$env:XDG_CONFIG_HOME = "$env:APPDATA\xdg.config"` with `--profile second-account` for the migration and deploy.
- `npm run db:migrate:remote` first failed with "No authentication token found". After an OAuth login the active account was still the wrong one; switching to `second-account` fixed it and `0002_audit_log.sql` applied ✅.
- The first deploy failed because the new Worker had no secrets, and `cf workers secrets update` returned 404 "This Worker does not exist on your account". I used `--secrets-file` from a temporary env file for the first deploy and removed it afterwards.
- The full test suite ran about 13 minutes and the default shell timeout was 900 seconds, so I split it into three batches and added up the results: 37 files, 244 tests, all passed.
- Some tests that do not apply D1 migrations print `Audit log write failed ... no such table: audit_log` to stderr. That is the non-fatal audit path working as designed; the tests still pass.
- Running `npx vitest run test/prompt-injection.spec.ts` failed with `TEST_DATABASE_URL is required for Postgres tests` because `npx` does not load `.dev.vars`. Running `npm test -- test/prompt-injection.spec.ts` worked because the `npm test` script uses `node --env-file-if-exists=.dev.vars`; the file is now captured in `screenshots/injection-test.png`.
- DNS rebinding cannot be fully pinned in Workers `fetch()`, so I documented it as a residual risk with the checks we do have rather than claiming it is impossible.
- In the tests, the Postgres client prints `This socket has been closed.` during teardown on remote Neon branches. The tests pass; it is teardown noise, not a failed query.

## Practice answers

Practice questions will be attempted later. The answers line (`Practice: 1 B, 2 D, ...`) will be updated here after attempting them, before step 22.

## Reflection

- What I learned: How to harden an MCP server end to end: start from a threat model, close each gap with code, then prove it with a test. The main guards are token issuer/audience and per-tool scopes, strict Zod inputs, tenant IDs only from the verified token, forced RLS on every business table, company text labelled untrusted data, HMAC-sealed confirmations bound to the user and arguments, secret redaction, a metadata-only audit log, per-user and per-IP rate limits, and DNS checks on client-supplied URLs.
- What was hard, and how I got past it: The hardest parts were proving tenant isolation across all 14 RLS tables, testing DNS rebinding with a mutable resolver, and running the long full suite in batches without timing out. The deploy had its own traps: the default Cloudflare account was wrong, the Worker did not exist yet so secrets could only go in through `--secrets-file`, and the remote D1 migration needed the right profile first. I worked through each one step by step and documented the one real limit (Workers `fetch()` cannot pin the resolved IP) instead of pretending it was fully closed.
- What I will learn next on my own: How to keep this threat model and its security tests updated as each new tool, widget or background job is added, how to run the checks in CI before every deploy, and how to verify the confirmation and injection behaviour live in Claude and ChatGPT.
