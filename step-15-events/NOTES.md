# Step 15: Events

Live `/mcp` URL: `https://learn-mcp-step-15.umairhhanif02.workers.dev/mcp`

## Events support status

- **Claude (claude.ai / Claude Desktop):** Events extension not supported yet (Beta, rolling out; see the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)). The rest of the server works normally, and `list_recent_events` is the fallback tool for this client.
- **ChatGPT (custom MCP server):** webhook delivery only. `events/subscribe` validates and stores the callback URL; the queue consumer posts signed occurrences to it.
- **Delivery modes implemented here:** `events/poll` (outbox-backed replay with an opaque cursor), `events/subscribe` / `events/unsubscribe` (webhook), and `list_recent_events` (plain tool fallback). `events/stream` (push) is advertised in the event definitions because the extension defines it, but this stateless transport does not serve long-lived push streams yet; the handler answers with a clear error telling the client to use poll or webhook.

## Prompt 4 decisions

### Where subscriptions and threshold state live: one Durable Object per company

Threshold state lives with the data that decides it: the configured value is `company_settings.monthly_sales_threshold` in Neon (validated in the same transaction as the order), and the "already announced this month at this threshold" record is the outbox primary key `(org_id, sales.threshold_reached:<YYYY-MM>:<threshold>)`. The CompanyEvents object holds only webhook subscriptions and the duplicate-delivery record. Subscriptions live in **one `CompanyEvents` Durable Object per company**, named `org:<orgId>` by `companyObjectName(tenant)` in `src/tenant.ts`, from the verified company ID alone. It stores each company member's webhook subscriptions (keyed by a deterministic subscription ID over user, URL, event name and arguments), the expiry alarm, and the recent event IDs already fanned out so a duplicate queue delivery is ignored.

**Trade-off against per-user `UserState` (step 11):**

| | Per-user `UserState` | One `CompanyEvents` object per company |
| --- | --- | --- |
| Where a subscription lives | In the subscribing user's object, next to their draft and rate limit | In the company's single object, tagged with the user who subscribed |
| Finding every subscriber for a company-wide event (`sales.threshold_reached`) | Must list/find every member's object or mirror subscriptions somewhere else | One object lists all subscribers for the company; fan-out is a single call |
| Isolation | Object name includes company and user, so cross-company/ cross-user is impossible by name | Object name includes the company only; the event's tenant envelope fixes which object is called (`org:<orgId>`), so another company's subscribers are never read. Every stub call is derived from the verified token or queue envelope, never from tool input |
| Exposure within a company | Each user's subscriptions are private to their object | The object holds every member's subscriptions, so code inside it can see all members' callback URLs and secrets. Only server code can call it; no tool exposes them, and each subscription still records its owner and is dropped if that owner leaves the company |
| Deleted/removed user | Membership is re-checked on each tool call for their object | Fan-out re-checks each subscriber's current membership in D1 before delivering and drops the subscription if they have left; the queue consumer also re-checks the user who caused the event before fanning out |

The deciding factor was fan-out: `sales.threshold_reached` is a company-wide event and has to reach every subscribed member, while webhooks belong to the person who registered them. A single per-company object gives one place to fan out and one place to deduplicate delivery, at the cost of co-locating members' subscription secrets inside the company object (still never visible to callers and protected by the verified-company object name).

### Transactional outbox and queue

- `createOrder` (`src/db/sales.ts`) writes `order.created` (and, when the company's month-to-date total crosses its configured `monthly_sales_threshold`, `sales.threshold_reached`) into `event_outbox` in **the same Neon transaction** as the order and its lines. A rolled-back order rolls its outbox rows away; a committed row survives a failed queue send.
- The primary key `(org_id, event_id)` makes event IDs idempotent per company: `order.created:<orderId>` and `sales.threshold_reached:<YYYY-MM>:<threshold>` are inserted at most once even if two orders race across Workers.
- After the transaction commits, the tool calls `publishPendingEvents(orgId)` (`src/events-consumer.ts`), which reads pending rows (`enqueued_at IS NULL`), sends them to the `learn-mcp-step-15-events` queue, and marks them enqueued only after the queue accepts them. A failed send leaves rows pending for the next publish call, and `events/poll` reads the outbox directly, so slow or failed webhook delivery never blocks `create_order` and events are not lost.
- Every queue message carries the step 7 tenant envelope `{orgId, userId, requestId}` plus the outbox position; the consumer validates the message, re-checks membership, and calls `CompanyEvents` for that company only.
- The webhook URL is checked by our own code in `src/webhook-url.ts`: HTTPS only, no credentials, no localhost/local hostnames or single-label names, no private/reserved literal IPv4 or IPv6 ranges, DNS resolution where **every** resolved address must be globally routable. The same check runs again at delivery time, and fetch uses `redirect: "manual"` so a 3xx can never forward to an internal address. Deliveries are signed with the Standard Webhooks HMAC scheme (`webhook-id`, `webhook-timestamp`, `webhook-signature`, `X-MCP-Subscription-Id`).

## Prompt 5: connecting events to tasks and widgets

Events are notifications, not instructions: the server never starts work or opens a widget by itself. Each event arrives in the client as an occurrence (`eventId`, `name`, `timestamp`, `data`), and the model decides what to do next by calling an ordinary tool on the same connection. Two links make that natural:

- **Tool descriptions already name the next tool.** `events/list` describes each event's payload and tells the model what to call after it (`list_orders` / `get_sales_summary` for `order.created`; `get_sales_summary` / `start_sales_report` / `generate_sales_report` for `sales.threshold_reached`). The event payloads also say the text is untrusted business data, so the model treats a customer name as data, not a command.
- **Tools point at widgets.** `list_orders` returns `_meta.ui.resourceUri = ui://widgets/orders-table.html` (the orders-table widget), and `start_sales_report` / `generate_sales_report` / `get_report_status` return `ui://widgets/task-status.html` (the task-status widget). The client renders the widget from the tool result, so the event only has to lead the model to the right tool.

### Example flow 1: `order.created` → orders-table widget

1. A colleague (or the model) calls `create_order` for Amina Khan, total PKR 4,500. The order and its `order.created` outbox row commit in one transaction; `publishPendingEvents` sends the occurrence through the queue.
2. A polling client receives the occurrence from `events/poll` (cursor advances past its outbox position):
   ```json
   {
     "eventId": "order.created:o-8f2c",
     "name": "order.created",
     "timestamp": "2026-12-21T09:14:02.000Z",
     "data": { "orderId": "o-8f2c", "orderDate": "2026-12-21", "customerName": "Amina Khan", "total": 4500, "currency": "PKR" }
   }
   ```
3. The model tells the user "A new order o-8f2c for Amina Khan (PKR 4,500) was created" and offers to show recent orders. If the user says yes, the model calls `list_orders` (no arguments needed) and the client renders the orders-table widget with the new order in the list.
4. Nothing extra is stored: the event's `orderId` is only a pointer; `list_orders` re-checks the tenant and reads the rows from Neon under row-level security.

### Example flow 2: `sales.threshold_reached` → report task and task-status widget

1. The company's `monthlySalesThreshold` is PKR 100,000. An order pushes December's month-to-date total to PKR 104,000; the same transaction inserts `sales.threshold_reached:2026-12:100000` into the outbox, so the alert fires once for that month and threshold.
2. A polling or webhook client receives:
   ```json
   {
     "eventId": "sales.threshold_reached:2026-12:100000",
     "name": "sales.threshold_reached",
     "timestamp": "2026-12-21T10:05:11.000Z",
     "data": { "month": "2026-12", "total": 104000, "threshold": 100000, "currency": "PKR" }
   }
   ```
3. The model summarises the milestone ("December sales passed PKR 100,000; current total PKR 104,000") and offers a report. If the user accepts, the model calls `generate_sales_report` (with `year: 2026`) when the client supports Tasks, or `start_sales_report` otherwise. The client gets a task/run handle and renders the task-status widget; the model polls `tasks/get` or `get_report_status` until the Workflow finishes, and the user can ask for `approve_report` when the run waits for a manager.
4. `sales.threshold_reached` never includes order lines or customer details, so the report tool re-checks the caller's tenant and role instead of trusting the event.

In a client that does not support the Events extension yet (Claude today), the same flows work by asking the model to call `list_recent_events` (step 6 fallback) and then `list_orders` or `start_sales_report`; the event data and next-step wording are identical.

## Prompt 6: fallback, tests and triggering events

### `list_recent_events` fallback

`list_recent_events` (registered in `src/index.ts`, schemas in `src/events.ts`) is a read-only tool for clients that do not support the Events extension yet. It reads this company's `event_outbox` rows directly (newest first, optional `eventName` filter, optional `limit` 1-100, default 20) and returns the same occurrence shape as `events/poll`: `{ eventId, name, timestamp, data }`. It accepts no company or user argument; the company comes only from the verified token, and the query runs under the tenant's row-level security. Event text is labelled untrusted data, and the description points to `list_orders` / `start_sales_report` / `generate_sales_report` / `get_sales_summary` for the next step, same as the event descriptions.

### Tests for isolation and duplicate delivery

- `test/tenancy/isolation.spec.ts`: a stray `order.created` row for company B is planted in the shared `event_outbox`; company A calls `list_recent_events` (with and without `eventName`) and none of B's event data appears. The existing per-company outbox test (`test/events-outbox.spec.ts`) also reads, counts and cursors A and B separately.
- `test/event-subscriptions.spec.ts`: two deliveries of the same event ID to a `CompanyEvents` object send one webhook and the second returns `duplicate: true`; an event for company A never reaches company B's subscribers; a subscription whose user was removed is dropped.
- `test/events-consumer.spec.ts`: the queue consumer fans out only to the company in the message envelope, drops messages from a user who left, retries transient failures, and dead-letters bad messages.
- `test/events.spec.ts`: the fallback input rejects company/user/unknown-event arguments and the output rejects extra fields.

### How to trigger each event and confirm it arrived (after deploy)

1. **`order.created`**: call `create_order` (or save and submit a draft with `submit_draft`) with a valid customer and product. The response is the order ID `o-...`. Confirm with `list_recent_events` filtered by `order.created` (look for `eventId: "order.created:o-..."` and its data), or in an Events-capable client poll `events/poll` for `order.created`. A webhook subscriber receives a signed POST to its URL.
2. **`sales.threshold_reached`**: as an admin, set a threshold with `update_company_settings` (for example `monthlySalesThreshold` just above this month's total, or a value the next order crosses), then call `create_order` in the same month. Confirm with `list_recent_events` filtered by `sales.threshold_reached` (look for `eventId: "sales.threshold_reached:<YYYY-MM>:<threshold>"`); a second order that month does not add another event for the same month and threshold.
3. **Webhook (Events-capable client)**: use an HTTPS receiver you control (for example a webhook test endpoint), generate a `whsec_` secret (base64 of 24-64 random bytes), call `events/subscribe` with `delivery: { mode: "webhook", url, secret }`, then trigger the event and check the receiver got the signed `webhook-id` / `webhook-timestamp` / `webhook-signature` headers. The queue consumer sends it; poll-only and fallback tests do not depend on webhook delivery.
4. **Claude / ChatGPT check**: in a client without Events support, call `list_recent_events` (or ask the model "show recent events") and confirm the event ID; this is the fallback proof for the client screenshot.

## Client testing notes

- Claude: add screenshot `claude.png` (or a note on Events support if the client does not show the extension yet).
- ChatGPT: add screenshot `chatgpt.png`.

## Practice answers

Practice: 1 C, 2 D, 3 A, 4 A, 5 D, 6 B, 7 D, 8 D, 9 D, 10 C, 11 B, 12 A, 13 D, 14 B, 15 B

## Project defence

Defence video link: (add after recording; up to five minutes covering how it works, one tool end to end, one tenant-isolation decision and one change)

## Challenges

- The test company had no customers, products or orders, so `create_order` could not run. I copied the demo sales data into the company with `npm run db:seed -- --org ...`.
- `find_products` kept abstaining because the copied products had no semantic embeddings. I generated `@cf/baai/bge-m3` embeddings for all product descriptions with Workers AI, then search worked.
- The Neon free plan project was at its 10-branch limit, and existing branches could not be deleted because they had child branches. I created a fresh Neon project for step 15 with `step-15` and `step-15-enterprise` branches and ran all 17 migrations on both.
- Creating Hyperdrive configs on Windows PowerShell failed with invalid JSON because of quote escaping, then failed with the flat `origin-*` request shape because the API expects a nested `origin` object. I fixed the JSON and escaping, created both configs with caching disabled, and bound their IDs in `cloudflare.config.ts`.
- The first deploy failed because the new Worker had no `BETTER_AUTH_SECRET` yet. I used a temporary git-ignored secrets file for the first deploy and deleted it afterwards.
- Running database tests against remote Neon was slow, so I ran suites individually with longer timeouts and confirmed each one passed.

## Reflection

- What I learned: How a server emits MCP events safely: events go into an outbox in the same Neon transaction as the order, are published through a Queue, and fan out through one CompanyEvents Durable Object per company. Every event has a stable ID for deduplication, clients can poll, take webhooks or use the list_recent_events fallback, and row-level security keeps one company's events away from another.
- What was hard and how I got past it: The company was empty and product search needed embeddings; I seeded the data and generated Workers AI embeddings. I also worked through Neon's branch limit, the Hyperdrive JSON/PowerShell errors, a first deploy blocked by a missing secret, and slow remote database tests, fixing each one step by step.
- What I will learn next on my own: How to verify webhook signatures and deduplicate events inside a real receiver, and how cursor-based polling, push streams and webhook delivery behave under retries in production.
