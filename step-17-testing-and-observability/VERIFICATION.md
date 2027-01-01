# Verification: Stockroom step 17, 2027-01-01, deployed version `6411d059`

Live server: https://learn-mcp-step-17.umairhhanif03.workers.dev/mcp  
Test company: `786d5c7c-e78b-4bb6-9796-a7589d625335` (`testforresult's company`), signed in as its owner. The commit is not yet made; this package describes the working tree that the learner will tag `step-17-done`.

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | `npm run typecheck`, `ARCHITECTURE.md` + `bash scripts/check-architecture.sh`, deliberate `pg` import in `src/index.ts:1` | pass; check failed as intended on the deliberate import, then passed after undo | `ARCHITECTURE.md`, `NOTES.md` (failure text), `.github/workflows/step-17-ci.yml` |
| 2. Automated tests | Vitest in the Workers runtime: 41 files / 274 tests full run, plus the new connector-role RLS test (`test/rls.spec.ts` 11/11), targeted 6 files / 44 tests after the `Client` type-import refactor; 30+30 manual eval prompts in claude.ai and ChatGPT | pass (exit 0); evals 29/30 Pass + 1 `N/A / fallback` in each client (P21 Tasks unsupported) | `test/`, `evals/manual-pass.md`, `evals/prompts.json`, `evals/tool-set-review.md` |
| 3. Browser | Claude in Chrome (in-app Chromium driving `claude.ai` with the `learn-mcp-step-17` connector enabled, signed in as the test user): 10 oracle prompts + 1 expected-fail probe; widgets `sales-chart.html` and `orders-table.html` read on screen | 10/10 oracle prompts matched, 1 expected mismatch detected; no console errors from our Worker or widgets | `verification/browser/case-01.jpg` … `case-07.jpg`, `case-10.jpg`, `case-11-expected-fail.jpg` |
| 4. Domain | 10 oracle cases worked out by the learner with their own SQL on Neon `step-17/neondb` (`SET ROLE sales_connector` for RLS checks) and D1 `audit_log`, plus 1 expected-fail refund probe; match rule: money exact to the cent in PKR, counts/IDs/rankings exact, refusal on cross-tenant; `npm run verify:oracle` (`scripts/verify-oracle.ts`) calls the tools over MCP as two test users (A = test-company owner, B = second test user in another company) and compares each structured result with the oracle | script exit 0: 10/10 matched; probe produced the intended 1000.00 mismatch (server 74452.00 vs oracle 73452.00) | `verification/oracle.md`, `scripts/verify-oracle.ts`, `package.json` (`verify:oracle`) |

## Browser and observability notes

- Browser driver decision (learner): **Claude in Chrome**, because it drives the same `claude.ai` session and MCP connector the client uses, so the widgets are read exactly where a real user sees them.
- Console errors on the page were only host-side (`faviconV2` 404 for `umairhhanif03.workers.dev` and Chromium's `Unrecognized Content-Security-Policy directive 'webrtc'` in the Claude MCP Apps host frame); none came from `learn-mcp-step-17` or our widget bundles.
- Live observability (Prompt 5/7): Claude `describe_schema` tool_call log (922 ms, trace `93c6a8cad6c782e0ac545e8c3367e97f`, 6 spans, HTTP 200) and ChatGPT `answer_business_question` log (1862 ms, trace `4ad1481d092aa29446ad3ca55b0318ab`, 10 spans, no errors); 3-hour metrics 25 requests, avg CPU 24.16 ms. See `OBSERVABILITY.md`.

## What failed and what I changed

- **P11 live permission bug:** `compare_designs` failed with `permission denied for schema staging` because migration 0006 revoked `staging` from `sales_connector` while the tests ran as the database owner. Learner chose option 1: migration `0018_compare_designs_staging_access.sql` adds tenant RLS and `SELECT` on `staging.flat_sales_1nf` only, plus a connector-role test. Re-run passed in both clients and in the browser (Case 6).
- **Architecture check on unchanged code:** failed on two pre-existing type-only `pg` imports outside `src/db/`. Learner chose to change the code and keep the rule: `src/db/pg.ts` now re-exports `Client`, and the two files import the type from there. Check passed afterwards.
- **Case 9 RLS verification:** as database owner (`neondb_owner`, `BYPASSRLS = true`) the cross-tenant run was visible even with `set_config`; rerunning with `SET ROLE sales_connector` returned 0 rows, confirming that the deployed Worker's role enforces tenant isolation.
- **Expected-fail probe (Case 11):** a PKR 1,000 refund recorded outside Stockroom makes the oracle 73,452.00 while the tool's structured result stays 74,452.00 — an intentional 1,000.00 mismatch. Claude adjusted its prose to 73,452.00 and explicitly said Stockroom's own figure stays 74,452.00. This is a data-source gap, not a bug; no code change was made. The check detects real differences instead of rubber-stamping.
- **ChatGPT client-side blocks:** ChatGPT's safety check blocked the confirmed calls for `approve_report` (P22) and `update_company_playbook` (P24); tool selection and elicitation forms were correct, and the same flows succeeded in claude.ai. No server change was made for a client-side block.

## What this does not prove

- CI was added and simulated locally (`npm ci`, typecheck, architecture check, targeted tests), and repository secrets `STEP17_TEST_DATABASE_URL`, `STEP17_HMAC_SECRET` and `STEP17_BETTER_AUTH_SECRET` are set in the fork; the remote GitHub Actions run has not happened yet because the learner has not committed and pushed.
- The automated `npm run evals` call against the Claude API was not run on the zero-cost route; its script and 30-case validation exist, and 30+30 manual prompts replaced it.
- Level 3 ran on the embedded Chromium browser with the Claude connector, not on a separately installed Chrome extension or on ChatGPT's browser UI; ChatGPT was checked through its manual eval pass and live logs/traces only.
- These checks use the test company and seeded data, not real customer volumes, real payments, or long-running production traffic; Workers Logs/traces are retained up to 7 days on the free plan, while `audit_log` in D1 is durable.
