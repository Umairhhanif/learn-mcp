# Step 13 notes

/mcp: https://learn-mcp-step-13.umairhhanif02.workers.dev/mcp

## What I built

- Copied the step 12 server into `step-13-cloudflare-workflows/` and gave this step its own resources on the second Cloudflare account (`umairhhanif02`): Worker `learn-mcp-step-13`, D1 `learn-mcp-step-13-auth`, KV, Hyperdrive configs for the `step-13` and `step-13-enterprise` Neon branches (query caching off), the `learn-mcp-step-13-order-imports` queue and its DLQ, and the Workflow `learn-mcp-step-13-sales-report`.
- Migration `db/migrations/0014_sales_reports.sql`: `reports` and `report_parts` tables with `org_id` in every key, row-level security (`ENABLE` + `FORCE` + `tenant_isolation` policy using `current_setting('app.tenant_id', true)`), and least-privilege grants for `sales_connector`. Applied to both the `step-13` and `step-13-enterprise` branches.
- Migration `db/migrations/0015_report_expired_reason.sql`: adds `reports.expired_reason`, so an expired approval wait can be recorded and returned by the status tool. Applied to both branches.
- `GenerateSalesReportWorkflow` (`src/sales-report-workflow.ts`), declared with `exports.workflow` and bound as `REPORT_WORKFLOW` in `cloudflare.config.ts`:
  - `prepare-report`: creates or reuses the report row for `(org, run)`.
  - `check-starter`: re-checks in D1 that the starter is still a member with an allowed role, marks the report running, or refuses it.
  - `settle-imports`: `step.sleep("30 seconds")`, so orders still in the step 12 queue are counted.
  - `load-orders-page-<n>`: keyset-paginated reads of a year's orders; each page's summary is saved to `report_parts` keyed by `(org, run, page)`, and the step returns only a small cursor.
  - `compute-report`: combines the saved page summaries into monthly, product and customer totals.
  - `await-approval`: `step.waitForEvent("report_approval", { timeout: "3 days" })`; the run pauses with no CPU while waiting.
  - `expire-report`: on timeout, marks the report `expired` with a reason and never publishes.
  - `publish-report`: right before publishing, re-checks in D1 that the approver is still an admin/owner and the starter is still a member; otherwise refuses with a reason. Publishing is a conditional `UPDATE ... WHERE status = 'awaiting_approval'`, so a retried step never publishes twice.
  - `mark-failed`: records the failed step and error on the report row when retries run out.
  - Every named step is idempotent (fixed step names, writes keyed by org/run/page or the run row, conditional status updates).
- `start_sales_report` (`src/sales-reports.ts`, `src/index.ts`): strict input `{ year }` (2000–2100); passes the step 7 tenant envelope `{ orgId, userId, requestId }` in the Workflow params, creates a `queued` report row with a `rpt_<uuid>` run ID, starts the Workflow instance and returns the run ID right away. Write annotations + rate limit. If starting fails, marks the report `failed`.
- `get_report_status`: strict input `{ runId }`; reads only runs started by the signed-in user in the signed-in company (RLS + `org_id` + `user_id`), returns status, current step, pages read, short summary when computed, and any error/refusal/expiry reason. `readOnlyHint: true`. Never returns raw Workflow state.
- `approve_report`: strict input `{ runId }`; only a company owner/admin of the same company can approve a run that is `awaiting_approval`. Sends the `report_approval` event with `{ approverId }` to that one run; other companies' runs, other users' runs and non-admins are refused.
- Tests: `test/sales-report-workflow.spec.ts`, `test/sales-reports.spec.ts`, `test/query-review.spec.ts`, plus updates to `test/rls.spec.ts` and `test/tenant-isolation.spec.ts` for the new tables.

## Verification

- `npm run typecheck` passes.
- `test/sales-report-workflow.spec.ts`: 15/15 passed (prepare/check-starter/settle/ paged loads/compute, approval wait + publish, timeout expiry, demoted approver refused, removed starter refused, retry-safe publish, status visibility, admin-only approval, invalid approval payload refused).
- `test/sales-reports.spec.ts` + `test/query-review.spec.ts`: 10/10 passed (input schemas, status text formatting, every `REPORT_SQL` query carries `org_id`).
- `test/rls.spec.ts` + `test/tenant-isolation.spec.ts`: 21/21 passed with the `reports` and `report_parts` tables included.
- Migrations 0014 and 0015 applied to both Neon branches (`step-13` and `step-13-enterprise`).
- Deployed `learn-mcp-step-13` to `https://learn-mcp-step-13.umairhhanif02.workers.dev`; `/mcp` returns `401 missing authorization header` (OAuth protected) without a token.
- `npx cf workflows instances list --workflow-name learn-mcp-step-13-sales-report` shows each instance and its status; `instances get rpt_<runId>` showed the steps and retries.
- Live Claude test (`rpt_061fae41-3bf0-4c1b-a8f3-10026a105da6`): started the 2025 report, polled status to `awaiting_approval` with the summary (368 orders, revenue 3211.1, 920 units, top product Tea, top customer Bilal Ahmed, 2 pages read), approved as owner, then confirmed `published`. Workflow instance ended `complete` after `publish-report`.
- Live ChatGPT test (`rpt_d74f4fea-810a-47f9-969a-8c75c64a9fec`): same flow, `Published successfully` with the same 2025 summary and no errors.
- Screenshots saved in `screenshots/`.

## Challenges

- **First deploy failed with `BETTER_AUTH_SECRET is not set`:** the code reads the secret at Worker startup, but a brand-new Worker cannot receive a secret before it exists. Fixed by deploying once with a temporary `--secrets-file` containing only `BETTER_AUTH_SECRET` (created in a temp folder, never printed, deleted right after deploy). Later deploys work with plain `npm run deploy`.
- **Undocumented `waitForEvent` timeout error class:** the platform does not say which error a timed-out wait throws, so the wait is wrapped in a `try/catch`; any rejection is treated as no approval and goes to the `expire-report` step, which marks the run `expired` and never publishes.
- **Retry-safe publish:** a retried `publish-report` step can run after the report is already published. Fixed with a conditional update (`WHERE status = 'awaiting_approval'`) and, on a missed update, reading the row and reporting its existing outcome instead of publishing again.
- **Query-review test:** every business SQL query must mention `org_id`; the new report queries were written with `org_id` in every statement and added to the query-review list.
- **Slow and occasional flaky scratch-database tests:** each DB test file creates its own Neon scratch database, so the workflow suite took about 340 seconds; a couple of runs hit transient Neon connection drops and passed on rerun. Targeted test files were run instead of the whole suite each time.
- **New D1 on the second account is empty:** the copied Neon demo rows belong to `org_demo`; after a fresh sign-up and company creation the company needs demo data seeded (`npm run db:seed -- --org <companyId>`). The seed command's first background run finished after the first 2025 report had already been started, so that run correctly showed 0 orders and stayed in `awaiting_approval`. Re-ran the idempotent seed (368 orders / 371 order items copied with duplicate keys skipped) and started a new report, which produced the full 2025 summary. The earlier empty run was left unapproved instead of publishing an empty snapshot.

## Screenshots

- `screenshots/claude1.png`: starting the 2025 report in Claude (`rpt_061fae41-...`).
- `screenshots/claude2.png`: Claude thread showing `awaiting_approval`, approval sent, and `published` confirmation with the summary.
- `screenshots/chatgpt1.png` to `screenshots/chatgpt4.png`: ChatGPT flow for the 2025 report (`rpt_d74f4fea-...`) through published.
- Published confirmation screenshots: `screenshots/claude2.png` and `screenshots/chatgpt4.png`.

## Practice answers

Practice: 1 C, 2 B, 3 A, 4 D, 5 B, 6 B, 7 A, 8 C, 9 D, 10 C, 11 C, 12 A, 13 D, 14 B, 15 D

- 1. **C** — durable execution saves each finished step's result, so a resumed run skips it.
- 2. **B** — only a step's result is saved; code outside steps can run again on replay, so the send belongs in a named step.
- 3. **A** — a tool should start long work and return a handle the model can check with a status tool.
- 4. **D** — `step.waitForEvent` waits for an outside event, and `approve_report` sends that event to the run.
- 5. **B** — steps are retried, so each must give the same result if it runs twice, for example an upsert keyed by the run ID.
- 6. **B** — every lookup checks ownership against the caller's company; secret IDs are not authorization.
- 7. **A** — a shared parameterised command or skill makes a repeated procedure one step.
- 8. **C** — Plan mode explores and proposes without editing, so the approach is agreed before changes.
- 9. **D** — shape the result to what the model needs: status, current step and the finished report.
- 10. **C** — a useful failure says where, why and what to do next.
- 11. **C** — `step.sleep` pauses without CPU and survives redeploys.
- 12. **A** — authority is checked at the moment of the consequential action, not only when the work began.
- 13. **D** — after checking the caller may approve, it sends that one run the event type the step expects.
- 14. **B** — saved results are matched by step name, so a changing name never matches and the step reruns.
- 15. **D** — step results have size limits; write large data to Neon and return a small reference.

## Reflection

- I learned how Cloudflare Workflows gives durable execution: each named step's result is saved, retries are automatic, `step.sleep` and `step.waitForEvent` pause a run without using CPU, and step names must stay fixed so saved results replay correctly.
- What was hard was the brand-new Worker needing `BETTER_AUTH_SECRET` before it existed, the undocumented `waitForEvent` timeout, and making publish safe to retry; I got past them with a temporary secrets file deleted right after deploy, a catch around the wait that expires the report, and a conditional update plus live D1 re-checks before publishing.
- Next I want to learn on my own how Workflows compare with Durable Objects and Queues for other long-running jobs, and how to write local tests for retry and backoff behaviour.
