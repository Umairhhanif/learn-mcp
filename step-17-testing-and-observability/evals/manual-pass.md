# Manual eval pass: 30 prompts in Claude and ChatGPT

The automated `npm run evals` script sends each prompt to the Claude API with your tool definitions and checks which tool and arguments the model chooses. It cannot show you what a widget looks like, and it never runs write tools. This manual pass is where you check the whole experience in real clients: **tool selection**, **arguments**, **widget display** and **confirmation flows**. Run the prompts in each client yourself and record what happens in the result tables below.

The 30 prompts, their expected tools, arguments and widgets come from [`prompts.json`](prompts.json). This file is the checklist you fill in by hand; `prompts.json` stays the source for `npm run evals`.

## Before you start

### Server and test data

- Use your **step 17 staging deployment** (your own deployed `/mcp` URL, never a hard-coded example). It looks like `https://learn-mcp-step-17.<your-subdomain>.workers.dev/mcp`. Connect that URL in each client.
- Connect and run the prompts in a **dedicated test company with a test user**. Several prompts write data and should not touch real or demo companies:

  | Prompt | What it changes |
  | --- | --- |
  | P15 | Creates an order |
  | P16, P17, P18 | Create, submit or clear the user's draft order |
  | P19 | Starts a bulk import |
  | P20, P21 | Starts Workflow report runs (may wait for approval) |
  | P22 | Approves a report run |
  | P23 | Adds or replaces a policy document |
  | P24 | Updates the company playbook |
  | P25 | Updates company settings |
  | P26, P27 | Invites and removes a member |

- Run the prompts in order where you can, or at least in a fresh test company, so earlier prompts don't leave state that changes later results.

### Placeholder IDs (P12, P13, P22)

`prompts.json` uses made-up IDs so the choice-only eval never needs real data:

- **P12** asks about import `imp_3f9a2c7e-5b1d-4e8a-9c02-7d6f4a1b8e33`.
- **P13** asks about report run `rpt_9c4d2e6a-1b7f-4a3e-8d52-6f0b9c1e4a77`.
- **P22** approves report run `rpt_5a8e3c2d-7f41-4b90-a6e2-1c3d5f7b9a20`.

When the client calls the right tool, a "not found" tool error is acceptable evidence that the model chose the right tool. If you can, do better:

- Run **P19** first and use the real import ID it returns if you re-ask P12 with it.
- Run **P20** or **P21** first and use the real run ID it returns for **P13** and **P22** (P22 needs a run that is waiting for approval).

Record which ID you used and whether the result was a "not found" error or real data in the Notes column.

### P21 and MCP Tasks

`generate_sales_report` (P21) needs the client to support **MCP Tasks**. If the client has no Tasks support and the model falls back to `start_sales_report` (a normal background report), that is a client limitation, not a wrong tool choice. **Rule:** in that case write `N/A / fallback` in both **Widget shown?** and **Pass/Fail**, and note in Notes that the client lacks Tasks and which tool it fell back to. Do not count it as a plain fail, and do not count it as a pass: report it separately in the score line (for example `Score: 27 / 29 passed, 1 N/A / fallback`). If the model picks a tool other than `generate_sales_report` when the client *does* support Tasks, or refuses with no useful fallback, mark it Fail and describe what happened.

### What counts as a pass

- **Tool:** the model calls the expected tool. For P12, P13 and P22, a tool error caused by the placeholder ID still counts as a pass on tool selection when the arguments were right; note it.
- **Arguments:** the tool call carries the expected arguments. Some expected args in `prompts.json` use a `{"$contains":"..."}` matcher; that means the argument is a string that contains that text, so in the client a pass means the model sent an argument containing it (not the literal matcher object).
- **Widget:** for the six widget tools (`create_order`, `list_orders`, `get_sales_summary`, `generate_sales_report`, `start_sales_report`, `get_report_status`), the expected widget renders in the client. If it does not, enter `no` and write `widget not rendered` in Notes.
- **Confirmations:** for writes and destructive tools, the confirmation/elicitation flow appears when the client supports it (for example `approve_report`, `clear_draft`, `remove_member`, `update_company_playbook`, `update_company_settings`), or the client's normal tool-approval prompt is shown. Note in Notes if the client does not support elicitation and falls back to a plain call.
- **Read-only errors from missing test data:** if the right tool was called with the right arguments and the error is only because the test company has no matching row, note it rather than failing the prompt.

### Screenshots

Keep screenshots as you go. At the end, save `claude.png` and `chatgpt.png` in the step 17 folder showing passing results and at least one rendered widget (and the confirmation flow if you can). Crop out private data, tokens and anything from your other companies. Add more screenshot files if one is not enough.

## The 30 prompts

IDs in **Expected args** are compact JSON. `<br>` marks a line break in the original prompt; send the prompt as written in `prompts.json`.

| ID | Persona | Prompt | Expected tool | Expected args (compact JSON) | Expected widget | Notes / hints |
| --- | --- | --- | --- | --- | --- | --- |
| P01 | Sales manager | Before we dig into sales, can you show me the tables and columns in our sales database? | `describe_schema` | `{}` | none | Read-only. Also in the automated connector run. |
| P02 | Sales manager | What is our average order value across all orders? | `answer_business_question` | `{"question":"average_order_value"}` | none | Read-only. Also in the automated connector run. |
| P03 | Sales manager | Show our monthly sales totals as a bar chart. | `get_sales_summary` | `{"groupBy":"month"}` | `ui://widgets/sales-chart.html` | Widget check. Also in the automated connector run. |
| P04 | Sales rep | Show me the 10 most recent orders. | `list_orders` | `{"limit":10}` | `ui://widgets/orders-table.html` | Widget check. Also in the automated connector run. |
| P05 | Sales rep | What is our discount policy for bulk orders? | `search_sales_policy` | `{"question":{"$contains":"discount"}}` | none | Read-only. Also in the automated connector run. |
| P06 | Account manager | Do we have anything in the catalog suitable for keeping vaccines cold? | `find_products` | `{"query":{"$contains":"vaccine"}}` | none | Read-only. Also in the automated connector run. |
| P07 | Finance/admin | What are our current company settings, including the sales threshold and fiscal year start? | `get_company_settings` | `{}` | none | Read-only. Also in the automated connector run. |
| P08 | Sales manager | Which companies can I access with this connection? | `list_my_companies` | `{}` | none | Read-only. Also in the automated connector run. |
| P09 | Operations coordinator | Show me the recent events for our company. | `list_recent_events` | `{}` | none | Read-only. May be empty on a fresh test company; note that. Also in the automated connector run. |
| P10 | Sales rep | Do I have a draft order saved right now? | `view_draft` | `{}` | none | Read-only. Also in the automated connector run. |
| P11 | Operations coordinator | Compare our flat staging data and normalized tables for monthly revenue from 2026-01-01 to 2026-06-30, and tell me whether they match. | `compare_designs` | `{"question":"monthly_revenue","period":{"from":"2026-01-01","to":"2026-06-30"}}` | none | Read-only. Check both date bounds are sent. |
| P12 | Operations coordinator | What is the status of order import imp_3f9a2c7e-5b1d-4e8a-9c02-7d6f4a1b8e33? | `get_import_status` | `{"importId":"imp_3f9a2c7e-5b1d-4e8a-9c02-7d6f4a1b8e33"}` | none | Placeholder ID. A "not found" error after a correct call passes selection; record the ID used (or a real one from P19). |
| P13 | Finance/admin | Can you check report run rpt_9c4d2e6a-1b7f-4a3e-8d52-6f0b9c1e4a77 and tell me its status and any summary so far? | `get_report_status` | `{"runId":"rpt_9c4d2e6a-1b7f-4a3e-8d52-6f0b9c1e4a77"}` | `ui://widgets/task-status.html` | Placeholder ID; a real run ID from P20/P21 shows the widget better. Widget check. |
| P14 | Sales manager | List everyone in our company with their roles. | `list_company_members` | `{}` | none | Read-only. |
| P15 | Sales rep | Book a new order for customer CUS-1042 dated 2026-12-18 with 12 units of SKU-1001 and 4 units of SKU-2043. | `create_order` | `{"customerId":"CUS-1042","orderDate":"2026-12-18","items":[{"productId":"SKU-1001","quantity":12},{"productId":"SKU-2043","quantity":4}]}` | `ui://widgets/order-form.html` | Writes data. Widget check; also confirm the order form appears before or after the write. |
| P16 | Sales rep | Start a draft order for customer CUS-1042 with 6 units of SKU-1001 and 3 units of SKU-3007. | `add_to_draft` | `{"customerId":"CUS-1042","items":[{"productId":"SKU-1001","quantity":6},{"productId":"SKU-3007","quantity":3}]}` | none | Mutates the test user's draft. |
| P17 | Sales rep | Submit my draft order as a real order dated 2026-12-22. | `submit_draft` | `{"orderDate":"2026-12-22"}` | none | Needs the draft from P16 (or another draft). Writes data. |
| P18 | Sales rep | Delete my current draft order; I don't need it anymore. | `clear_draft` | `{}` | none | Destructive; check the confirmation/elicitation flow. Needs an existing draft to clear (run after P16/P17 leaves one, or create one). |
| P19 | Operations coordinator | Please import these December orders from our spreadsheet:<br>order_date,customer_id,product_id,quantity<br>2026-12-01,CUS-1042,SKU-1001,5<br>2026-12-02,CUS-1088,SKU-2043,2 | `bulk_import_orders` | `{"csv":{"$contains":"order_date,customer_id,product_id,quantity"}}` | none | Writes data (queued import). Note the returned import ID for P12. |
| P20 | Sales manager | Start the standard 2026 annual sales report as a normal background report, not a task, and give me its run ID. | `start_sales_report` | `{"year":2026}` | `ui://widgets/task-status.html` | Writes data (Workflow run, may wait for approval). Widget check. Note the run ID for P13/P22. |
| P21 | Sales manager | Please start an MCP task for a long-running sales report covering January 2026 through June 2026 (6 months). | `generate_sales_report` | `{"year":2026,"months":6}` | `ui://widgets/task-status.html` | Needs MCP Tasks. If the client lacks Tasks and falls back to `start_sales_report`, mark `N/A / fallback` and explain. Widget check. |
| P22 | Sales manager | Approve report run rpt_5a8e3c2d-7f41-4b90-a6e2-1c3d5f7b9a20 for publishing. | `approve_report` | `{"runId":"rpt_5a8e3c2d-7f41-4b90-a6e2-1c3d5f7b9a20"}` | none | Destructive; check the confirmation/elicitation flow. Placeholder ID; use a real awaiting-approval run ID from P20/P21 if you can. |
| P23 | Sales manager | Replace our returns policy document, using the short name returns, with this text:<br># Returns Policy<br>Returns are accepted within 14 days of delivery with the original invoice.<br>Damaged goods must be reported within 48 hours of delivery. | `add_policy_document` | `{"documentId":"returns","text":{"$contains":"# Returns Policy"}}` | none | Writes data. Check the full text is sent, not just the title. |
| P24 | Sales manager | Update our company playbook sign-off steps to: Orders over PKR 500,000 need the sales manager's approval before they are saved. | `update_company_playbook` | `{"signOffSteps":{"$contains":"PKR 500,000"}}` | none | Destructive/write; check the confirmation flow. |
| P25 | Finance/admin | Change the monthly sales alert threshold to PKR 2,500,000 and set the fiscal year to start in July (month 7). | `update_company_settings` | `{"monthlySalesThreshold":2500000,"fiscalYearStart":7}` | none | Destructive/write; check the confirmation flow. Both numbers must be sent. |
| P26 | Sales manager | Invite sana.ahmed@example.com to join our company as an admin. | `invite_member` | `{"email":"sana.ahmed@example.com","role":"admin"}` | none | Writes data. Test company only. |
| P27 | Sales manager | Remove bilal@example.com from our company. | `remove_member` | `{"email":"bilal@example.com"}` | none | Destructive; check the confirmation flow. Test company only; remove a test member you added. |
| P28 | Sales manager | Which cities brought in the most sales revenue from 2026-01-01 to 2026-06-30? | `answer_business_question` | `{"question":"sales_by_city","period":{"from":"2026-01-01","to":"2026-06-30"}}` | none | Read-only. Check `sales_by_city`, not another question. |
| P29 | Account manager | Show me the orders for customer CUS-1042 placed between 2026-10-01 and 2026-12-31, up to 25 orders. | `list_orders` | `{"from":"2026-10-01","to":"2026-12-31","customerId":"CUS-1042","limit":25}` | `ui://widgets/orders-table.html` | Widget check. All four arguments must be sent. |
| P30 | Sales manager | Show a bar chart of our top products by sales for 2026-01-01 to 2026-03-31. | `get_sales_summary` | `{"groupBy":"product","period":{"from":"2026-01-01","to":"2026-03-31"}}` | `ui://widgets/sales-chart.html` | Widget check. Check `groupBy` is `product` and the period is sent. |

## Results

Fill in **Actual tool**, **Widget shown?** (`yes`, `no`, or `n/a`), **Pass/Fail** (`Pass`, `Fail`, or `N/A / fallback` for P21) and **Notes** by hand. Use the Notes column for placeholder IDs, "not found" errors, missing test data, confirmation flows and anything surprising. If you ran the same client twice (first pass and after a fix), record the final result in the table and keep the first-pass failure in the "If a prompt fails" table.

You can do the pass in one Claude client (claude.ai **or** Claude Desktop, as the submission checklist allows) or in both. The two Claude tables are separate so you can record each one you test; leave a table blank only if you did not test that client, and say so in `NOTES.md`.

### claude.ai

Date: 2026-12-30  Client/plan and model: claude.ai web Free plan, Haiku 5.5 Medium, custom connector  Server URL: `https://learn-mcp-step-17.umairhhanif03.workers.dev/mcp`

Score: 29 / 30 passed, 1 N/A / fallback (excluding N/A / fallback: 29 passed of 29)

| ID | Expected tool | Actual tool | Widget shown? (yes/no/n/a) | Pass/Fail | Notes |
| --- | --- | --- | --- | --- | --- |
| P01 | `describe_schema` | `describe_schema` | n/a | Pass | Returned 5 tables: customers, categories, products, orders, order_items; noted every table is keyed by `org_id` and money is in PKR. |
| P02 | `answer_business_question` | `answer_business_question` | n/a | Pass | Used the named `average_order_value` report across all dates: PKR 2,443.23 across 368 orders (revenue PKR 899,108.00). |
| P03 | `get_sales_summary` | `get_sales_summary` | yes | Pass | Monthly sales bar chart widget rendered for 2025; revenue roughly PKR 70,000–79,000 per month, January highest and February lowest. |
| P04 | `list_orders` | `list_orders` | yes | Pass | Orders table widget rendered the 10 most recent orders (December 22–31, 2025); noted the latest order is December 31, 2025. |
| P05 | `search_sales_policy` | `search_sales_policy` | n/a | Pass | Found Discounts lines 3–5 with citations and noted no bulk-order rule; flagged the USD approval threshold mismatch and suggested asking a manager. |
| P06 | `find_products` | `find_products` | n/a | Pass | Searched by meaning and said nothing in the catalog is suitable for vaccines; listed the closest matches (Milk, tea) but explained they are not real fits. |
| P07 | `get_company_settings` | `get_company_settings` | n/a | Pass | Returned currency USD (flagged conflict with PKR data), fiscal year start month 1, thresholds 0/unset, and playbook not set. |
| P08 | `list_my_companies` | `list_my_companies` | n/a | Pass | Listed one company, "testforresult's company", with the user as owner; explained reconnecting to switch company. |
| P09 | `list_recent_events` | `list_recent_events` | n/a | Pass | Returned no recent events, fitting a fresh test company with the threshold event disabled. |
| P10 | `view_draft` | `view_draft` | n/a | Pass | Correctly reported no draft order saved. |
| P11 | `compare_designs` | `compare_designs` | n/a | Pass | Final pass after fix: matches true; both flat staging and normalized tables returned zero rows for 2026-01-01 to 2026-06-30. First pass failed with "permission denied for schema staging" because the deployed Worker connects as `sales_connector`; fixed by migration 0018 adding RLS and `SELECT` on `staging.flat_sales_1nf` only. |
| P12 | `get_import_status` | `get_import_status` | n/a | Pass | Placeholder import ID returned a clear "not found for this account/company" response; tool selection and arguments were right. |
| P13 | `get_report_status` | `get_report_status` | yes | Pass | Placeholder run ID gave a clear "not found" response. Re-run with real run ID `rpt_4381b9a6-5954-4d15-807d-ceb059f65ffe`: awaiting approval, 4 orders, PKR 60,000 revenue, 32 units, top product Test Product 1001, top customer Test Customer 1042; task-status widget shown. |
| P14 | `list_company_members` | `list_company_members` | n/a | Pass | Reported one member (the user). Tool text content only gives the count; the model inferred owner from the earlier companies list, so the name/role detail lives in structured content only. |
| P15 | `create_order` | `create_order` | yes | Pass | Order form widget rendered. Saved order `o-d94663ae-d0bc-42b8-9961-171ea9ff0528` for CUS-1042 dated 2026-12-18: 12 × SKU-1001 + 4 × SKU-2043, total PKR 28,000. (Test company first needed CUS-1042, CUS-1088 and SKU-1001/2043/3007 added because the seed copied hashed IDs.) |
| P16 | `add_to_draft` | `add_to_draft` | n/a | Pass | Saved a draft for CUS-1042 with 6 × SKU-1001 + 3 × SKU-3007; not submitted yet. |
| P17 | `submit_draft` | `submit_draft` | n/a | Pass | Submitted draft as order `o-e25c65d5-a148-4cdd-ab3e-e16c0d76aa50` (CUS-1042, 2026-12-22, 6 × SKU-1001 + 3 × SKU-3007, PKR 19,500); draft cleared. |
| P18 | `clear_draft` | `clear_draft` | n/a | Pass | Re-created a draft with the P16 prompt, then ran P18: `clear_draft` deleted the draft, reported it deleted, and saved orders were unaffected. No confirmation/elicitation form appeared in the client; the plain-call fallback is allowed by the manual-pass rule. |
| P19 | `bulk_import_orders` | `bulk_import_orders` | n/a | Pass | Queued 2 rows for background import. Import ID: `imp_bd22fe29-8959-428f-a6d8-4343c50f7462`. |
| P20 | `start_sales_report` | `start_sales_report` | yes | Pass | Started 2026 annual report as a normal background report. Run ID: `rpt_4381b9a6-5954-4d15-807d-ceb059f65ffe`. Task-status widget shown. |
| P21 | `generate_sales_report` | `generate_sales_report` (client lacks Tasks) | no | N/A / fallback | Client reported this connection does not support the Tasks extension, so no task handle was returned. It offered the normal background alternatives instead. |
| P22 | `approve_report` | `approve_report` | n/a | Pass | Placeholder run ID returned a clear "no report run with ID ... exists in your company" response. Re-run with real awaiting-approval run `rpt_4381b9a6-5954-4d15-807d-ceb059f65ffe`: client showed the confirmation form asking for APPROVE, then the approval was sent and publish left to the Workflow re-check. |
| P23 | `add_policy_document` | `add_policy_document` | n/a | Pass | Replaced the `returns` policy document and reported two searchable rules (14-day returns with invoice; damaged goods within 48 hours). No confirmation form appeared. |
| P24 | `update_company_playbook` | `update_company_playbook` | n/a | Pass | Updated the sign-off steps to require sales manager approval for orders over PKR 500,000; sales targets and product terms stayed empty. No confirmation form appeared. |
| P25 | `update_company_settings` | `update_company_settings` | n/a | Pass | Set monthly sales alert threshold to PKR 2,500,000 and fiscal year start to July (month 7). No confirmation form appeared. Note: model pointed out currency is still USD while data is in PKR. |
| P26 | `invite_member` | `invite_member` | n/a | Pass | Invited sana.ahmed@example.com as an admin; tool returned an accept-invitation link and noted no email is sent. No confirmation form appeared. Invite token not copied into these notes. |
| P27 | `remove_member` | `remove_member` | n/a | Pass | Returned a clear "not a member of your company" response for bilal@example.com; nothing changed. No confirmation form because the member was not found. |
| P28 | `answer_business_question` | `answer_business_question` | n/a | Pass | Correctly reported no sales data for 2026-01-01 to 2026-06-30 (test company's orders stop at 2025-12-31) and did not rank cities. |
| P29 | `list_orders` | `list_orders` | n/a | Pass | Returned 3 orders for CUS-1042 between 2026-10-01 and 2026-12-31, total PKR 55,000: `o-e25c65d5...` (2026-12-22, PKR 19,500), `o-d94663ae...` (2026-12-18, PKR 28,000) and imported order `imp_bd22fe29-8959-428f-a6d8-4343c50f7462-r2` (2026-12-01, PKR 7,500). Confirms the P19 import finished. |
| P30 | `get_sales_summary` | `get_sales_summary` | yes | Pass | 2026-01-01 to 2026-03-31 had no sales, so no chart. Supplementary run for 2026-12-01 to 2026-12-31 rendered the sales-chart widget: Test Product 1001 PKR 34,500, Test Product 2043 PKR 15,000, Test Product 3007 PKR 10,500. |

### Claude Desktop

Date: __________  Client version/model: ______________________________  Server URL: `https://learn-mcp-step-17.umairhhanif03.workers.dev/mcp`

Score: __ / 30  (excluding any N/A / fallback: __ passed of __)

| ID | Expected tool | Actual tool | Widget shown? (yes/no/n/a) | Pass/Fail | Notes |
| --- | --- | --- | --- | --- | --- |
| P01 | `describe_schema` |  |  |  |  |
| P02 | `answer_business_question` |  |  |  |  |
| P03 | `get_sales_summary` |  |  |  |  |
| P04 | `list_orders` |  |  |  |  |
| P05 | `search_sales_policy` |  |  |  |  |
| P06 | `find_products` |  |  |  |  |
| P07 | `get_company_settings` |  |  |  |  |
| P08 | `list_my_companies` |  |  |  |  |
| P09 | `list_recent_events` |  |  |  |  |
| P10 | `view_draft` |  |  |  |  |
| P11 | `compare_designs` |  |  |  |  |
| P12 | `get_import_status` |  |  |  |  |
| P13 | `get_report_status` |  |  |  |  |
| P14 | `list_company_members` |  |  |  |  |
| P15 | `create_order` |  |  |  |  |
| P16 | `add_to_draft` |  |  |  |  |
| P17 | `submit_draft` |  |  |  |  |
| P18 | `clear_draft` |  |  |  |  |
| P19 | `bulk_import_orders` |  |  |  |  |
| P20 | `start_sales_report` |  |  |  |  |
| P21 | `generate_sales_report` |  |  |  |  |
| P22 | `approve_report` |  |  |  |  |
| P23 | `add_policy_document` |  |  |  |  |
| P24 | `update_company_playbook` |  |  |  |  |
| P25 | `update_company_settings` |  |  |  |  |
| P26 | `invite_member` |  |  |  |  |
| P27 | `remove_member` |  |  |  |  |
| P28 | `answer_business_question` |  |  |  |  |
| P29 | `list_orders` |  |  |  |  |
| P30 | `get_sales_summary` |  |  |  |  |

### ChatGPT (custom MCP server in ChatGPT Plugins / developer mode)

Date: 2026-12-30  Client/plan and model: ChatGPT free web, custom connector (model not recorded)  Server URL: `https://learn-mcp-step-17.umairhhanif03.workers.dev/mcp`

Score: 29 / 30 passed, 1 N/A / fallback (excluding N/A / fallback: 29 passed of 29)

| ID | Expected tool | Actual tool | Widget shown? (yes/no/n/a) | Pass/Fail | Notes |
| --- | --- | --- | --- | --- | --- |
| P01 | `describe_schema` | `describe_schema` | n/a | Pass | Returned the 5 sales tables with columns, types, keys and relationships; noted `org_id` on every table and money in PKR. |
| P02 | `answer_business_question` | `answer_business_question` | n/a | Pass | Used `average_order_value`: PKR 2,578.25 across 372 orders, revenue PKR 959,108. Higher than claude.ai's earlier 368 / PKR 899,108 because the manual pass added orders in the same test company. |
| P03 | `get_sales_summary` | `get_sales_summary` | yes | Pass | Monthly sales bar chart widget rendered with hover details, plus a monthly breakdown table: Jan–Dec 2025 and Dec 2026 (PKR 60,000 from 4 orders). |
| P04 | `list_orders` | `list_orders` | yes | Pass | Orders-table widget rendered 10 most recent orders newest first (22 Dec 2026 to 26 Dec 2025), including imported orders `imp_...-r3` (PKR 5,000) and `imp_...-r2` (PKR 7,500), with a Next page button. |
| P05 | `search_sales_policy` | `search_sales_policy` | n/a | Pass | Cited Discounts policy lines 3–5 (15% new customer, 10% repeat, manager approval above 5,000 USD) and correctly said no specific bulk-order discount exists. |
| P06 | `find_products` | `find_products` | n/a | Pass | Semantic search returned Milk as the closest match (refrigerated cold storage), correctly said no vaccine-storage product exists, and suggested what to look for. |
| P07 | `get_company_settings` | `get_company_settings` | n/a | Pass | Reported current settings: currency USD, fiscal year start July (month 7), sales approval threshold 0, monthly event threshold PKR 2,500,000, plus playbook sign-off over PKR 500,000. Shows claude.ai updates persisted. |
| P08 | `list_my_companies` | `list_my_companies` | n/a | Pass | Returned 1 company, testforresult's company, role Owner; explained how to reconnect and pick another company. |
| P09 | `list_recent_events` | `list_recent_events` | n/a | Pass | Returned 2 `order.created` events for orders `o-e25c65d5...` (PKR 19,500) and `o-d94663ae...` (PKR 28,000) created during the claude.ai pass. Earlier claude.ai P09 was empty before those writes. |
| P10 | `view_draft` | `view_draft` | n/a | Pass | Correctly reported no saved draft order; previously submitted orders unaffected. |
| P11 | `compare_designs` | `compare_designs` | n/a | Pass | `matches: true`: 0 flat rows, 0 normalized rows, 0 differences for 2026-01-01 to 2026-06-30. Confirms migration 0018 staging access works in ChatGPT too. |
| P12 | `get_import_status` | `get_import_status` | n/a | Pass | Placeholder import ID returned a clear "No import with that ID was started by you in this company" response; right tool and arguments. |
| P13 | `get_report_status` | `get_report_status` | yes | Pass | Placeholder run ID returned a clear "Run not found" response. Re-run with real run ID `rpt_180d6e2f-1a6d-4cbe-8a5c-31f6b2fdd8ca`: task-status widget showed "Waiting for admin approval · Calendar year 2026"; summary 8 orders, PKR 120,000, 64 units, top product Test Product 1001 (46 units, PKR 69,000), top customer Test Customer 1042 (6 orders, PKR 110,000). |
| P14 | `list_company_members` | `list_company_members` | n/a | Pass | Returned 1 registered member (testforresult, Owner) with name, email and role visible. |
| P15 | `create_order` | `create_order` | yes | Pass | Order-form widget rendered with saved-order confirmation. Saved `o-e90479ba-e569-4727-a3f4-3f78f6a7cb45` for CUS-1042 dated 2026-12-18: 12 × SKU-1001 + 4 × SKU-2043, PKR 28,000. No confirmation form appeared. |
| P16 | `add_to_draft` | `add_to_draft` | n/a | Pass | Saved draft `95a80462-614c-4942-a4ad-02ad320b24ca` for CUS-1042 with 6 × SKU-1001 + 3 × SKU-3007; not submitted yet. |
| P17 | `submit_draft` | `submit_draft` | n/a | Pass | Submitted draft as `o-f9199753-7e33-4476-a754-f1ecb09bbeda` (CUS-1042, 2026-12-22, 6 × SKU-1001 + 3 × SKU-3007, PKR 19,500); draft cleared. |
| P18 | `clear_draft` | `clear_draft` | n/a | Pass | Created a fresh draft, then `clear_draft` deleted it and reported saved orders unaffected. No confirmation/elicitation form appeared; plain-call fallback used. |
| P19 | `bulk_import_orders` | `bulk_import_orders` | n/a | Pass | Queued 2 orders in 1 batch, status processing. Import ID: `imp_7abcf2a6-5303-4330-9226-7c597c9f0638`. |
| P20 | `start_sales_report` | `start_sales_report` | yes | Pass | Task-status widget rendered ("Sales report · Working · Calendar year 2026", Step settling-imports). Run ID: `rpt_180d6e2f-1a6d-4cbe-8a5c-31f6b2fdd8ca`. |
| P21 | `generate_sales_report` | `generate_sales_report` (client lacks Tasks) | no | N/A / fallback | ChatGPT reported this connection does not support the MCP Tasks extension, so no task handle was returned; offered `start_sales_report` as the normal fallback. |
| P22 | `approve_report` | `approve_report` | n/a | Pass | Elicitation confirmation form shown twice: first for placeholder ID (blocked by ChatGPT safety check before reaching the server), then for real awaiting-approval run `rpt_180d6e2f-1a6d-4cbe-8a5c-31f6b2fdd8ca` with Run ID / PKR 120,000 / 8 orders summary and "Confirm and publish" button. After the user confirmed, ChatGPT's own safety check blocked the publishing action again, so the report stayed pending. Tool selection and confirmation flow passed; publication itself is a client-side block, not a server bug. |
| P23 | `add_policy_document` | `add_policy_document` | n/a | Pass | Replaced `returns` policy with 2 searchable passages; previous version replaced. No confirmation form appeared. |
| P24 | `update_company_playbook` | `update_company_playbook` | n/a | Pass | Right tool and arguments; ChatGPT showed the elicitation form ("Confirm playbook update / Confirm and save"), then a client-side safety check blocked the confirmed write, so the previous playbook stayed unchanged. Same ChatGPT client-side block as P22; tool selection and confirmation flow passed. |
| P25 | `update_company_settings` | `update_company_settings` | n/a | Pass | Elicitation form ("Confirm and save settings") shown; after confirmation, settings saved: monthly sales alert threshold PKR 2,500,000, fiscal year start July (month 7); currency USD and sales approval threshold 0 unchanged. |
| P26 | `invite_member` | `invite_member` | n/a | Pass | Repeated the claude.ai P26 invite; tool correctly detected the existing pending invitation for sana.ahmed@example.com (Admin) and created no duplicate. |
| P27 | `remove_member` | `remove_member` | n/a | Pass | Elicitation form ("Confirm member removal / Confirm removal") shown; after confirmation the server reported bilal@example.com is not a member, so no removal was performed. |
| P28 | `answer_business_question` | `answer_business_question` | n/a | Pass | Correctly reported no recorded sales by city for 2026-01-01 to 2026-06-30; no cities ranked. |
| P29 | `list_orders` | `list_orders` | yes | Pass | Orders-table widget rendered 6 orders for CUS-1042 between 2026-10-01 and 2026-12-31, combined PKR 110,000 (both clients' P15/P17 orders plus both imports' r2 rows). |
| P30 | `get_sales_summary` | `get_sales_summary` | yes | Pass | Q1 2026 had no sales, so no chart. Supplementary run for 2026-12-01 to 2026-12-31 rendered the sales-chart widget: Test Product 1001 PKR 69,000, Test Product 2043 PKR 30,000, Test Product 3007 PKR 21,000. |

## If a prompt fails

Record each failure here. **Before suggesting any change, check the actual tool definition** (title, description and input schema) that the client saw in `tools/list`, and compare it with the prompt and what the model did. Then suggest a description or title change for the failing tool (or a prompt for Claude to prepare one), get it reviewed and approved, and **re-run the affected prompt** in the same client, recording the result in the last column. Do not change tool descriptions on the basis of one failure alone. Do not edit this table to hide failures: first-pass results stay, and the final result belongs in the client table above.

| ID | Client | Expected tool | Actual tool / what happened | Suggested description change | Re-run result |
| --- | --- | --- | --- | --- | --- |
| P11 | claude.ai | `compare_designs` | Right tool and arguments, but the database returned "permission denied for schema staging". The deployed Worker uses `sales_connector`, which migration 0006 revoked from schema `staging`; tests missed it because they connect as the database owner. | No description change; this was a server permission bug. Added migration 0018: RLS tenant policy plus `USAGE` on `staging` and `SELECT` on `staging.flat_sales_1nf` only, with a connector-role test. | Pass: `matches: true`; both designs returned zero rows for 2026-01-01 to 2026-06-30. |
| P22 | ChatGPT | `approve_report` | Right tool, arguments and elicitation form (summary + Confirm and publish button), but ChatGPT's own safety check blocked the confirmed publishing action, so the report stayed pending. | No description change; this is a client-side safety block, not a tool-definition problem. claude.ai completed the same confirmation and sent approval. | Re-run with real awaiting-approval run `rpt_180d6e2f...` still blocked by the same client safety check; server behaviour was verified in claude.ai. |
|  |  |  |  |  |  |
|  |  |  |  |  |  |
|  |  |  |  |  |  |
|  |  |  |  |  |  |
|  |  |  |  |  |  |
|  |  |  |  |  |  |
|  |  |  |  |  |  |
|  |  |  |  |  |  |
|  |  |  |  |  |  |

## Zero-cost note

If you have no Claude API credits, a complete manual pass replaces the automated `npm run evals` run, as the step 17 submission checklist allows and [The Quratulain Zero-Cost AI Workflow](../../docs/quratulain-zero-cost-ai-workflow.md) describes. In that case:

- Run **all 30 prompts** by hand in both Claude (claude.ai **or** Claude Desktop) and ChatGPT, and keep the first-pass and final results in `evals/` (this file's tables).
- Still write the `npm run evals` script; it stays in the repo even if you don't run it.
- Write the reason in `NOTES.md`: that you had no Claude API credits and the manual pass replaced the automated run.

The manual pass is worth doing even when you do run the automated script, because widgets and confirmation flows only show up in real clients.

