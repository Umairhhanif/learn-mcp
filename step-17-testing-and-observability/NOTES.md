# Step 17 notes: Testing, Evals and Observability

Live server: https://learn-mcp-step-17.umairhhanif03.workers.dev/mcp
Route: On my own
Hours: in class 0 · at home 9 · total 9
Defence video: n/a (step 17 is not a milestone)

## What I built and how to run it

In Step 17, I added Vitest unit/integration tests, AI evals, observability/audit logging, an architecture check script, CI workflow checks, and four-level verification (including browser testing and an independent SQL/audit oracle).
To run and verify the project locally, use: `npm install`, `npm run dev`, `npm test`, `npm run typecheck`, `bash scripts/check-architecture.sh`, and `npm run deploy`.

## My decisions

In Step 17 I made these choices:

- **Zero-cost evals:** I had no paid Claude API key, so I followed the Quratulain Zero-Cost AI Workflow and skipped the live `npm run evals` API run. I still wrote `scripts/evals.ts` and `evals/prompts.json` (30 cases) and confirmed `npm run evals -- --validate` passes. Instead I ran all 30 prompts by hand in both claude.ai and ChatGPT (29/30 Pass in each, P21 `N/A / fallback` because neither client supports MCP Tasks), and recorded first-pass failures, fixes and final results in `evals/manual-pass.md`.
- **P11 staging permission bug:** On the first manual pass `compare_designs` failed with `permission denied for schema staging` — the deployed Worker uses `sales_connector`, but migration 0006 had revoked the whole `staging` schema, and Vitest had missed it because tests connect as the database owner. I chose option 1 over the bigger migration: add tenant RLS to `staging.flat_sales_1nf` only and grant `USAGE` on `staging` plus `SELECT` on that one table (`0018_compare_designs_staging_access.sql`), with a connector-role test in `test/rls.spec.ts`. Re-runs passed in claude.ai, ChatGPT and browser Case 6.
- **Tool-set review:** After 60 prompt runs there was no tool confusion, so I marked all 20 review rows "Keep as is (no change)" and kept all 27 tool names — no rename, merge or removal. The contract test pins those names, and no live evidence justified a structural change.
- **Architecture rules and check:** I decided R1–R4 one at a time (transactions/tenant, tenant keys and DO names, secrets, folder imports). When the check failed on two old type-only `pg` imports outside `src/db/`, I chose to change the code — `src/db/pg.ts` re-exports `Client` — and keep the rule strict, so only `src/db/` ever names `pg`. I also added a deliberate `import { Client } from "pg";` to `src/index.ts:1` to prove the check fails with the rule, file and line, then undid it; the failure text is in this file.
- **Verification design:** I chose Claude in Chrome for Level 3 because it drives the same claude.ai session and connector a real user uses. I picked the 10 oracle cases and the match rule (money exact to the cent in PKR, exact counts/IDs/rankings, refusal on cross-tenant), then worked out every answer myself from my own SQL on Neon `step-17/neondb` and D1 `audit_log` — never from the server's code. I also added Case 11, an expected-fail PKR 1,000 refund probe that produced the intended 1,000.00 mismatch, to prove the comparison catches real data gaps.
- **One lesson I learned:** `neondb_owner` has `BYPASSRLS`, so `FORCE ROW LEVEL SECURITY` still did not hide another company's row in the Neon SQL Editor. I had to `SET ROLE sales_connector` — the same least-privilege role the deployed Worker uses — before RLS really applied.

Factual pointers already recorded in this folder:
- 4 architecture rules R1–R4 decided one at a time; see `ARCHITECTURE.md`.
- Tool-set review: 20/20 rows "Keep as is (no change)"; see `evals/tool-set-review.md`.
- P11 fix: migration `0018_compare_designs_staging_access.sql` + connector-role test in `test/rls.spec.ts` (option 1, tenant RLS and `SELECT` on `staging.flat_sales_1nf` only).
- Type-only `Client` imports in `src/order-import-consumer.ts` and `src/policy-search.ts` now come from `src/db/pg.ts`, so only `src/db/` names the `pg` package.

## Zero-cost eval note

The live `npm run evals` call was skipped because it needs a paid Claude API key (`ANTHROPIC_API_KEY` is not set). Following [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md), `scripts/evals.ts` and `evals/prompts.json` (30 cases) are still written and `npm run evals -- --validate` passes. All 30 prompts were run by hand in **claude.ai** (29/30 Pass, P21 `N/A / fallback`) and **ChatGPT** (29/30 Pass, P21 `N/A / fallback`); first-pass failures, fixes and final results are in `evals/manual-pass.md`, with `claude.png`, `claude-confirmation.png` and `chatgpt.png` in this folder.

## Tests and observability evidence

- Full Vitest suite in the Workers runtime: 41 test files, 275 tests (full run 274 passed before the P11 connector-role test was added; `test/rls.spec.ts` 11/11 passed, `test/observability.spec.ts` 4/4 passed).
- Deployed versions: `58a70900-de7c-4266-8182-fe67e309d7c0` (Prompt 5) and `6411d059-b29a-49a2-81ff-bfa832521bc8` (Prompt 7); `/api/auth/ok` returned 200 `{"ok":true}`.
- Live tool-call logs and traces from both clients are quoted in `OBSERVABILITY.md`: Claude `describe_schema` (922 ms, trace `93c6a8cad6c782e0ac545e8c3367e97f`, 6 spans, HTTP 200) and ChatGPT `answer_business_question` (1862 ms, trace `4ad1481d092aa29446ad3ca55b0318ab`, 10 spans, no errors).
- Metrics query over a 3-hour window (`cf o11y telemetry query`, view `calculations`): 25 requests for `learn-mcp-step-17`, average `$workers.cpuTimeMs` 24.16 ms.
- CI workflow: `.github/workflows/step-17-ci.yml` at the repo root runs `npm ci`, `npm run typecheck`, `bash scripts/check-architecture.sh` and `npm test` on every push and pull request, with `working-directory: step-17-testing-and-observability`. Local simulation of install, typecheck and architecture check passed; targeted Vitest run after the `Client` type-import change passed 6 files / 44 tests (EXIT=0).
- For CI in the learner's own fork, set repository secrets `STEP17_TEST_DATABASE_URL`, `STEP17_HMAC_SECRET` and `STEP17_BETTER_AUTH_SECRET`. The full `npm test` job needs `STEP17_TEST_DATABASE_URL` so tests can create and drop scratch databases; never point it at shared dev or production data.

## Architecture check failure (deliberate driver import)

On unchanged code, `bash scripts/check-architecture.sh` first failed on two pre-existing type-only `pg` imports outside `src/db/`; those files were changed to import `Client` from `src/db/pg.ts` while the rule stayed the same. Then `import { Client } from "pg";` was deliberately added to line 1 of `src/index.ts` (a tool module), the check was run, and the edit was undone. Output:

```text
R1/R4 (only src/db/ may import the pg driver): src/index.ts:1:import { Client } from "pg"; // TEMPORARY deliberate architecture-check violation
ARCHITECTURE CHECK FAILED: 1 violation(s) found.
EXIT=1
```

After undoing the edit, `bash scripts/check-architecture.sh` printed `ARCHITECTURE CHECK PASSED: all 4 rules clean.` (EXIT=0). `npm run typecheck` also passed.

## Practice

Practice: 1 D, 2 B, 3 B, 4 C, 5 B, 6 D, 7 A, 8 D, 9 D, 10 D, 11 C, 12 A, 13 B, 14 D, 15 C

## Reflection

- What I learned: I now understand how MCP really works — Claude or ChatGPT does not touch Neon directly; it sends a `tools/call` to our `/mcp` Worker, which verifies the company from the token and runs the query under row-level security. I learned the difference between Vitest (my own code's logic), evals (the AI model's tool choice and real deployment errors) and the oracle (an independent business answer from my own SQL). I also learned structured `tool_call` logs, trace spans, `ARCHITECTURE.md` boundaries, and why `neondb_owner` with `BYPASSRLS` needs `SET ROLE sales_connector` to check RLS properly.
- What was hard, and how I got past it: The hardest part was the P11 live bug — `permission denied for schema staging` — because all 275 tests passed as the database owner while the deployed Worker used `sales_connector`. I fixed it with migration 0018 (tenant RLS + `SELECT` on `staging.flat_sales_1nf` only) and a connector-role test, then re-ran it in both clients and in the browser. Finding the right Neon project/branch (`learn-mcp-step-15 / step-17`, database `neondb`, not the archived or scratch test databases) and reading the right statement tab in the Neon SQL Editor also took time; step-by-step checking got me through. ChatGPT's safety check blocking `approve_report` and `update_company_playbook` was surprising, but tool selection and the confirmation form were correct and the same flows worked in claude.ai.
- What I will learn next on my own: I want to understand MCP Tasks and Events extensions better (both clients lack Tasks, so P21 was `N/A / fallback`), how to set the CI repository secrets and read a real GitHub Actions run, longer observability retention with Logpush or OpenTelemetry, and then work through the step 17 practice questions and the CCDV-F exam domains.
