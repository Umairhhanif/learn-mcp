# Observability

Where to look when something breaks on the `learn-mcp-step-17` Worker.

The server has three kinds of evidence:

1. **Tool-call logs**: one structured JSON line per tool call, kept by Workers Logs.
2. **Traces**: automatic platform spans plus custom spans around database, queue and workflow work.
3. **Audit table**: one durable row per tool call in D1 (`audit_log`, from step 16).

The logs and traces are for debugging recent traffic. The audit table is the long-lived record of who called which tool and how it ended.

## Tool-call logs

Every tool call that reaches a handler writes one JSON line from `src/audit.ts` (the formatter is `logToolCall` in `src/observability.ts`). Successful calls go to `console.log`; calls with `result: "error"` go to `console.error` so they land in the error level.

```json
{"event":"tool_call","tool":"list_orders","orgId":"org_example","userId":"user_example","durationMs":84,"result":"ok","at":"2026-12-30T10:15:00.000Z","traceId":"4bf92f3577b34da6a3ce929d0e0e4736"}
```

| Field | Meaning |
| --- | --- |
| `event` | Always `tool_call`, so one filter finds every tool call. |
| `tool` | The MCP tool name, for example `list_orders` or `create_order`. |
| `orgId` | The verified company ID from the token. |
| `userId` | The verified user ID from the token. |
| `durationMs` | Wall-clock time inside the tool handler, rounded to milliseconds. |
| `result` | `ok`, `error`, `input_required` (elicitation form), `confirmation_required` (two-call fallback) or `not_confirmed` (user declined). |
| `errorType` | Only on failures: the thrown error's class and code (for example `ReportNotFoundError` or `Error:ECONNRESET`), or `tool_error` when the handler returned a normal MCP `isError` result. |
| `at` | ISO timestamp when the line was written. |
| `traceId` | Present when the invocation is traced; use it to open the matching trace. |

**Never logged:** tool arguments, tool results, SQL, row values, email addresses, tokens, secrets or connection strings. Error messages are reduced to their class and code, because a Postgres error or a tool result can echo row values or a connection string. Secrets in tool results are still scrubbed before they reach the client (`src/audit.ts`).

The order-import consumer, events consumer and report workflow also keep their existing `console.error` lines for background failures; those messages go through `redactError` / `redactSecrets` first.

## Traces

Logs and traces are enabled in `cloudflare.config.ts` under `observability`:

```ts
observability: {
  logs: { enabled: true, invocationLogs: true, persist: true },
  traces: { enabled: true, headSamplingRate: 1, persist: true },
}
```

Cloudflare records automatic spans for platform work (fetch calls, KV reads, D1 queries, Workers AI calls, Hyperdrive connections), and the server adds custom spans with `withSpan` (`src/observability.ts`, which wraps `tracing.enterSpan`):

| Span | Where it is emitted | Attributes | What it covers |
| --- | --- | --- | --- |
| `mcp.tool <name>` | `src/audit.ts` | `mcp.tool.name`, `org.id` | One tool handler call; the parent of its database, queue and workflow spans. Status is `ok` or `error`, and thrown errors are recorded as exceptions. |
| `db.tenant_transaction` | `src/db/tenant-db.ts` | `db.system=postgres` | Tenant routing, `set_config('app.tenant_id', ...)` and the transaction for `forTenant`. |
| `db.client` | `src/db/pg.ts` | `db.system=postgres` | One short-lived Postgres client: connect, the query work and close. No connection string is attached. |
| `queue.send order-imports` | `src/order-imports.ts` | `messaging.system`, `messaging.destination.name`, `messaging.batch.message_count` | Sending CSV import batches to the order-imports queue. |
| `queue.send events` | `src/events-consumer.ts` | `messaging.system`, `messaging.destination.name`, `messaging.batch.message_count` | Publishing outbox events to the events queue. |
| `queue.process` | `src/index.ts` (`queue()` handler) | `messaging.system`, `messaging.destination.name`, `messaging.batch.message_count` | One consumed batch from any queue or dead-letter queue, including its database writes. |
| `workflow.create sales-report` | `src/sales-reports.ts` | `workflow.name`, `report.run_id` | Starting a durable report run. |
| `workflow.status sales-report` | `src/sales-reports.ts` | `workflow.name`, `report.run_id` | Reading a run's status. |
| `workflow.terminate sales-report` | `src/sales-reports.ts` | `workflow.name`, `report.run_id` | Cancelling a run. |
| `workflow.send_event sales-report` | `src/sales-reports.ts` | `workflow.name`, `report.run_id`, `workflow.event.type` | Sending an approval or confirmation event to a waiting run. |
| `workflow.run sales-report` | `src/sales-report-workflow.ts` | `workflow.name` | One Workflow run from start to finish. |

Spans nest by async context: a tool call is the outer `mcp.tool <name>` span, a `db.tenant_transaction` with its `db.client` children sits inside it, and a queue send or workflow call sits beside it. A failed span records the exception and gets status `error`; its parent tool span then fails too. The `traceId` in a tool-call log line names the trace to open.

## Where to look

### In the Cloudflare dashboard

1. **Workers & Pages** > `learn-mcp-step-17` > **Observability**.
2. **Logs**: filter on `event` = `tool_call`, then narrow by `tool`, `userId` or `orgId`. Error-level lines are the failed tool calls and background errors.
3. **Traces**: open the trace whose ID matches the `traceId` in the log line, or find it by time. The waterfall shows the `mcp.tool` span, its database, queue and workflow children, and the automatic platform spans.
4. **Metrics**: requests, errors, subrequests and CPU time for the Worker.
5. **Queues** (account sidebar): backlog, retries and the dead-letter queues (`learn-mcp-step-17-order-imports-dlq`, `learn-mcp-step-17-events-dlq`).
6. **Workflows**: runs of `learn-mcp-step-17-sales-report`, their current step and errors.

### From the CLI

Run from `step-17-testing-and-observability/` with the Cloudflare profile you deploy with (`--profile` when the account has several):

```bash
# Live stream of logs and events for this Worker (Ctrl+C to stop)
npx cf observability tail --worker learn-mcp-step-17

# Stored fields and values
npx cf o11y telemetry keys
npx cf o11y telemetry values --key tool

# Ad-hoc stored query: one tool-call log line (replace the timestamps)
npx cf o11y telemetry query --body '{"queryId":"step17-tool-calls","view":"events","limit":10,"timeframe":{"from":1798787826505,"to":1798789326505},"parameters":{"needle":{"value":"tool_call"}}}'

# Ad-hoc stored query: the trace summary for a traceId
npx cf o11y telemetry query --body '{"queryId":"step17-trace","view":"traces","timeframe":{"from":1798787826505,"to":1798789326505},"parameters":{"needle":{"value":"93c6a8cad6c782e0ac545e8c3367e97f"}}}'

# Metrics: request count and average CPU time grouped by service
npx cf o11y telemetry query --body '{"queryId":"step17-metrics","view":"calculations","timeframe":{"from":1798784054635,"to":1798794854644},"parameters":{"calculations":[{"operator":"count","alias":"requests"},{"operator":"avg","key":"$workers.cpuTimeMs","keyType":"number","alias":"avg_cpu_ms"}],"groupBys":[{"type":"string","value":"$metadata.service"}]}}'
```

`npx cf observability tail` shows events as they arrive; `npx cf o11y telemetry query` runs a temporary or saved query through the Observability query API. Both read the same Workers Logs and traces enabled in `cloudflare.config.ts`. On Windows PowerShell, pass `--body` after the `--%` stop-parsing token so the JSON quotes survive (for example `npx cf o11y telemetry query --% --body "{\"queryId\":...}"`).

## Live evidence (2027-01-01)

From a real `describe_schema` tool call made by Claude through the deployed Worker version `58a70900-de7c-4266-8182-fe67e309d7c0`:

```json
{"event":"tool_call","tool":"describe_schema","orgId":"786d5c7c-e78b-4bb6-9796-a7589d625335","userId":"6J8ypad5WLQC1ebsYIcmscoy1XdR40Hk","result":"ok","at":"2027-01-01T07:37:13.353Z","traceId":"93c6a8cad6c782e0ac545e8c3367e97f","durationMs":922}
```

The matching trace `93c6a8cad6c782e0ac545e8c3367e97f` has 6 spans over 1135 ms, HTTP 200, no failed spans:

| Span | Duration | Role |
| --- | --- | --- |
| `POST` (root) | 1135 ms | `POST /mcp`, `http.response.status_code = 200`, `user_agent.original = Claude-User` |
| `d1_all` | 99 ms | Auth membership lookup in D1 |
| `mcp.tool describe_schema` | 1035 ms | Custom tool span, `mcp.tool.name`, `org.id` |
| `db.client` → `connect` | 921 ms | Short-lived Postgres client and Hyperdrive connect |
| `d1_run` | 113 ms | `INSERT INTO audit_log` for the tool call |

One `error`-level line ("Postgres client error: This socket has been closed.") was emitted when the short-lived client closed at the end of this successful call; the parent span and HTTP response are `ok`. No arguments, results, SQL row values or secrets appear in the tool-call log line.

A second live call from **ChatGPT** on deployed version `6411d059-b29a-49a2-81ff-bfa832521bc8`:

```json
{"event":"tool_call","tool":"answer_business_question","orgId":"786d5c7c-e78b-4bb6-9796-a7589d625335","userId":"6J8ypad5WLQC1ebsYIcmscoy1XdR40Hk","result":"ok","at":"2027-01-01T09:23:17.373Z","traceId":"4ad1481d092aa29446ad3ca55b0318ab","durationMs":1862}
```

Its trace `4ad1481d092aa29446ad3ca55b0318ab` has 10 spans over 2196 ms, root `POST /mcp`, no errors. A 3-hour metrics query over `learn-mcp-step-17` reported 25 requests with an average `$workers.cpuTimeMs` of 24.16 ms.

### In the audit table

The `audit_log` table in the step's D1 database keeps one row per tool call even after Workers Logs expire:

```sql
SELECT created_at, org_id, user_id, tool, result, duration_ms
FROM audit_log
ORDER BY created_at DESC
LIMIT 50;
```

Run it with `npx cf d1 query <database-id> --sql "SELECT ..."` (the database ID is the `AUTH_DB` id in `cloudflare.config.ts`). A call rejected before the tool handler runs (bad token, missing scope, invalid input schema) has no audit row and no `tool_call` log; look for the HTTP status and error response in the Worker's request logs instead.

## Runbook: where to look when something breaks

| Symptom | First look | Then |
| --- | --- | --- |
| A tool returns an error to the model or user | `audit_log` for that tool and user, then the `tool_call` log line | Open the trace with its `traceId`. A `tool_error` is a handled refusal or validation message returned to the model; a named error class is a thrown failure whose exception is recorded on the `mcp.tool` span. |
| A tool is slow or times out | The trace waterfall for the slow call | Compare `db.tenant_transaction` / `db.client` time with `queue.send` and `workflow.*` spans. Slow database spans point at Neon or Hyperdrive; a slow queue send points at the queue binding. |
| Database error or a suspected cross-tenant problem | The failing `mcp.tool` span and its `db.tenant_transaction` child | Confirm the tool never accepts an `orgId` or `userId`; check the `org.id` attribute and the audit row's `org_id`. Run the cross-tenant suite in CI (`test/tenancy/isolation.spec.ts`). |
| Order import looks stuck | `get_import_status` for the import ID | Check the order-imports queue backlog and dead-letter queue, then `queue.process` traces and logs for the batch and its refused rows. |
| Events are not arriving | The events queue and its dead-letter queue | Search logs for `events:` lines and check `queue.send events` / `queue.process` spans. Unpublished rows stay in the outbox and are sent on the next publish or read by `events/poll`. |
| A sales report is waiting or failed | `get_report_status` (or `tasks/get`) for the run ID | Open `workflow.run sales-report` and `workflow.send_event sales-report` traces, and the Workflow run in the dashboard. A report waiting for approval stays `awaiting_approval` until an admin calls `approve_report`. |
| Sign-in or OAuth fails | Worker request logs for `/api/auth/*` and the sign-in pages | A `401` on `/mcp` is normal for a call without a valid token; `/api/auth/ok` shows whether auth is alive. Rejected calls never reach a tool handler, so they are not in `audit_log`. |
| Traffic or error rate looks wrong | Workers metrics (requests, errors, CPU) | Use logs and traces for the same time window to find the tool or route. |

## Limits of this setup

- Workers Logs and traces are stored by Cloudflare for a limited time (up to 7 days on the free plan, with a daily ingestion limit); export with Logpush or an OpenTelemetry destination if you need longer retention. The D1 `audit_log` table is the durable tool-call record.
- Tracing samples every request (`headSamplingRate: 1`), which is right for bootcamp traffic. Lower the rate if a production server gets heavy traffic.
- No alerts are configured. There is no paging or on-call rotation; check the dashboard or CLI when a client reports a problem.
- Logs include company and user identifiers (`orgId`, `userId`) for routing and support, but never tool inputs, tool outputs or row contents.
