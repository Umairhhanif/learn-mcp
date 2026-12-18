# Step 12 notes

/mcp: https://learn-mcp-step-12.umairhhanif02.workers.dev/mcp

Practice: 1 B, 2 D, 3 A, 4 C, 5 D, 6 B, 7 A, 8 C, 9 D, 10 A, 11 B, 12 A, 13 B, 14 D, 15 C

## What I built

- Copied the step 11 server into `step-12-queues/` and gave this step its own resources on the second Cloudflare account (`umairhhanif02`): Worker `learn-mcp-step-12`, D1 `learn-mcp-step-12-auth`, KV, Hyperdrive configs for the `step-12` and `step-12-enterprise` Neon branches (query caching off), and the queues `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`.
- Migration `db/migrations/0013_order_imports.sql`: `imports` and `import_failures` tables with `org_id` in every key, row-level security (`ENABLE` + `FORCE` + `tenant_isolation` policy using `current_setting('app.tenant_id', true)`), and least-privilege grants for `sales_connector` (`SELECT, INSERT, UPDATE` only, no `DELETE`/`TRUNCATE`). Applied to both `step-12` and `step-12-enterprise` (`1 applied, 12 already applied` on each).
- `bulk_import_orders` (`src/order-imports.ts`, `src/db/imports.ts`, `src/index.ts`):
  - Strict input `{ csv }` only (no `orgId`/`userId`).
  - CSV header `order_date,customer_id,product_id,quantity` in any column order, trimmed and case-insensitive; quoted fields, BOM and CRLF handled; blank lines skipped while spreadsheet row numbers are kept (header is row 1).
  - Limits: 256 KB, 5,000 data rows, 128 characters per field, each refused with a clear recoverable error.
  - Records the `imports` row (`processing`, `rows_total`, `user_id`, `request_id`) before queueing, splits rows into batches of 50 (chunked at 100 messages per `sendBatch`), wraps every message in the step 7 tenant envelope `{ orgId, userId, requestId }`, returns `{ importId, rowsQueued, batchesQueued }` immediately, and marks the import `refused` if queueing fails.
  - Annotations: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`; counts on the 20 writes/minute rate limit.
- Queue consumer and dead-letter queue consumer (`src/order-import-consumer.ts`, `queue()` handler in `src/index.ts`):
  - Validates the message schema, reads the company from the message's tenant envelope and looks up the import inside that company only.
  - Re-checks membership and role in D1 (`resolveTenant`) before every batch and before writing dead-letter failures; if the user was removed or the role may not import, marks the import `refused` with a reason and writes nothing.
  - Locks the import row (`FOR UPDATE`), validates each row (date, quantity 1–10000, customer/product exist), saves each order header + item in a savepoint, copies `unit_price` from the catalog, and records failed rows in `import_failures` with spreadsheet row number and reason.
  - Idempotent writes: order id `<importId>-r<rowNumber>`, `ON CONFLICT DO NOTHING`, counters increase only for new rows, so a redelivered batch creates no duplicate orders or double counts.
  - Retries transient errors (database/connection/D1 failures); acks permanent ones (malformed message, unknown import, mismatched envelope, already finished). Finished statuses: `completed`, `completed_with_errors`, `refused`.
  - DLQ consumer marks rows that ran out of retries as failed with a reason, so an import never stays `processing` forever.
- `get_import_status` (`src/order-imports.ts`, `src/db/imports.ts`, `src/index.ts`):
  - Strict input `{ importId }`; returns only imports started by the signed-in user in this company (`org_id` + `user_id` + RLS).
  - Returns `status`, `finished`, `rowsTotal`, `rowsDone`, `rowsFailed`, `refusedReason`, the first 20 failures `{ rowNumber, reason }`, `failureCount`, and `failuresTruncated`.
  - Read-only annotation (`readOnlyHint: true`), small text summary plus `structuredContent`, clear error when the import is not the user's or does not exist.

## Verification

- `npm run typecheck` passes.
- `test/order-imports.spec.ts` + `test/query-review.spec.ts` + `test/tenant-isolation.spec.ts`: 20 tests passed (CSV validation, limits, batching/envelope, import row, RLS isolation, enqueue failure refusal, tool annotations/input strictness).
- `test/order-import-consumer.spec.ts`: 6/6 tests passed (valid + bad rows with reasons, idempotent redelivery, cross-company/envelope forgery, user removed mid-import refuses remaining batches, transient retry/role refusal/malformed ack, DLQ consumer idempotency).
- `test/import-status.spec.ts`: 4/4 tests passed (failure list capped at 20 with total count, same-company other user and other-company hidden, finished/refused reporting through the tool, strict input schema). `test/query-review.spec.ts` also passes with the new SQL.
- Deployed `learn-mcp-step-12` to `https://learn-mcp-step-12.umairhhanif02.workers.dev`; `/mcp` responds `401` with OAuth protected-resource metadata until authorized.
- Queue metrics checked with `npx cf queues metrics get`: before and after the import, both `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq` show `backlog_count: 0`.
- Live end-to-end test against the deployed URL (temporary script, deleted after): OAuth sign-up → company select → consent → token → `/mcp` `tools/list` → seeded demo data into the new company → `bulk_import_orders` with 6 rows (2 valid, 4 bad) returned `importId` `imp_ec988494-38cb-4fae-8e69-118e55221daa`, `rowsQueued: 6`, `batchesQueued: 1`; `get_import_status` polled `processing` twice then `completed_with_errors`, `finished: true`, `rowsDone: 2`, `rowsFailed: 4`, failures on rows 3–6 with the expected reasons.
- Claude and ChatGPT live tests done in both clients (main import with failed rows, bad header rejected, unknown import ID error); screenshots saved in `screenshots/` (see below).

## Challenges

- **First deploy failed with `BETTER_AUTH_SECRET is not set`:** the code reads the secret at Worker startup, and a brand-new Worker cannot receive a secret before it exists (`cf workers secrets update` returned 404). Fixed by deploying once with a temporary `--secrets-file` containing only `BETTER_AUTH_SECRET` (created in a temp folder, never printed, deleted immediately after deploy). Future deploys work with plain `npm run deploy`.
- **Second account setup:** the `second-account` profile is bound to this step's folder, and its Workers subdomain had to be registered as `umairhhanif02` before `BETTER_AUTH_URL` could be set to the final `workers.dev` URL.
- **New D1 is empty on the second account:** unlike earlier steps, the new live URL needs a fresh sign-up and company. The copied Neon demo rows belong to `org_demo`, so the company was seeded with `npm run db:seed -- --org <companyId>` (personal company `b093d116-813c-48fa-b4d5-137610ad5206` created by the live test) before the sample CSV's valid rows could import.
- **Hyperdrive create/edit:** configs were created with raw API bodies using credentials from `.dev.vars` without printing them, query caching was turned off on both, and temporary JSON files were deleted.
- **Consumer test bug (not production code):** the "user removed mid-import" test used `org-remove` but seeded customers/products only for `org-a` and `org-b`, so both rows failed validation (`rows_done: 0`) instead of saving. Added `org-remove` to the seed loop and the test passed.
- **Status test fixture:** directly inserted `import_failures` rows did not update the `imports.rows_failed` counter, which the consumer normally increments together; the fixture was updated to match real behaviour. The tool test also exceeded the 30s default timeout while opening several Neon connections, so fixtures were seeded with one direct SQL connection and the test got a 120s timeout.
- **Transient Neon connection drops in tests:** a couple of scratch-database runs failed with `Connection terminated unexpectedly` / `This socket has been closed`; rerunning passed, and the server's retry-on-transient-error design already covers this in production.
- **Dead-letter queue needs its own consumer:** without one, messages that run out of retries sit for four days and the import never finishes. Added a second `triggers.queue` entry and its own consumer branch in `handleQueueBatch`.

## Screenshots

- Claude screenshots in `screenshots/`: `claude1.png`, `claude2.png`, `claude2-1.png`, `claude3.png`, `claude4.png`, `claude5.png` — import result (`completed_with_errors`, 2 saved, 4 failed) with failed row reasons, bad header rejection, unknown import ID error, and the orders list.
- ChatGPT screenshots in `screenshots/`: `chatgpt1.png`, `chatgpt1-1.png`, `chatgpt2.png`, `chatgpt2-1.png`, `chatgpt3.png` — import result (`imp_b291ec52-...`, 2 saved, 4 failed), raw status with orders showing `-r2` and `-r7`, and bad header rejection.

## Practice answers

- 1. **B** — delivery is at least once, so writes need an idempotency key (import ID + row number).
- 2. **D** — return an import ID straight away and let `get_import_status` read the `imports` table later.
- 3. **A** — a dead-letter queue keeps repeated failures, and per-row errors tell the user what to fix.
- 4. **C** — many independent pieces fit a Queue; a Workflow fits one job with ordered steps and waits.
- 5. **D** — the company comes from the message's tenant envelope set from the verified token, never from the file.
- 6. **B** — treat imported text as data and enforce authorization with server-side role checks.
- 7. **A** — personal command permissions go in `.claude/settings.local.json`, which is kept out of Git.
- 8. **C** — keep a size limit with a clear error and plan uploads for later; tool arguments pass through model context.
- 9. **D** — a queue has one consumer, so shared names let one step steal another step's messages; use one queue per step.
- 10. **A** — deliver the same batch twice in a test and assert row counts and counters do not change.
- 11. **B** — acknowledge per message, retry only failures, and keep writes idempotent.
- 12. **A** — use larger batches in one transaction with idempotent writes and a batch timeout.
- 13. **B** — re-check current membership and role before writing; stop and record why if the right is gone.
- 14. **D** — store each failed row's number and reason on the import and return them through the status tool.
- 15. **C** — the consumer lives in the same Worker that serves `/mcp`, bound as both producer and consumer.

## Reflection

- I learned how a queue splits a big import into independent batches, how idempotent keys make at-least-once delivery safe, and how a dead-letter queue keeps an import from staying `processing` forever.
- What was hard was the first deploy needing `BETTER_AUTH_SECRET` before the Worker existed, plus flaky scratch-database tests; I got past it with a temporary secrets file that was deleted right after deploy, and by fixing the real test-seed bug instead of guessing.
- Next I want to learn on my own how Cloudflare Workflows compare with Queues for jobs that need ordered steps and waits.
