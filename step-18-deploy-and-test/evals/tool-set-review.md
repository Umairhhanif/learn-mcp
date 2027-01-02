# Whole-tool-set review: overlap and confusion (preliminary)

> **Preliminary review.** This was written from the server's tool descriptions, titles, input schemas, annotations and the server instructions string in `src/index.ts`, plus the contract in `test/mcp-contract.spec.ts`. It was written **before** the evals ran. On the zero-cost route the live `npm run evals` call was skipped and replaced by the 30+30 manual pass in `evals/manual-pass.md`; see [What the manual pass showed](#what-the-manual-pass-showed-2026-12-30) for the evidence and [How to use the eval results](#how-to-use-the-eval-results) for how a later automated run would update it.

The goal is to review the **whole tool set**, not one tool at a time: find tools that overlap or that a model is likely to confuse, and decide what to keep, rename, merge, remove or clarify. Nothing here has been changed in code; every item is a proposal for you to decide.

## Inventory at a glance

- **27 tools** are advertised on every request (the same list for every company):
  - **14 read-only** (`readOnlyHint: true`): `answer_business_question`, `compare_designs`, `describe_schema`, `find_products`, `get_company_settings`, `get_import_status`, `get_report_status`, `get_sales_summary`, `list_company_members`, `list_my_companies`, `list_orders`, `list_recent_events`, `search_sales_policy`, `view_draft`.
  - **5 destructive** (`destructiveHint: true`, all behind the elicitation confirmation gate): `approve_report`, `clear_draft`, `remove_member`, `update_company_playbook`, `update_company_settings`.
  - **8 other writes** (`readOnlyHint: false`, `destructiveHint: false`): `add_policy_document`, `add_to_draft`, `bulk_import_orders`, `create_order`, `generate_sales_report`, `invite_member`, `start_sales_report`, `submit_draft`.
- **4 MCP Apps widgets**, linked from 6 tools through `_meta.ui.resourceUri`:
  - `ui://widgets/order-form.html` ← `create_order`
  - `ui://widgets/orders-table.html` ← `list_orders`
  - `ui://widgets/sales-chart.html` ← `get_sales_summary`
  - `ui://widgets/task-status.html` ← `generate_sales_report`, `start_sales_report`, `get_report_status`
- **2 skill resources** (`skill://company-playbook/SKILL.md`, `skill://monthly-sales-review/SKILL.md`). No prompts are advertised.
- **Extensions are separate from tools.** The Tasks extension (`tasks/get`, `tasks/update`, `tasks/cancel`) and the Events extension (`events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`, `events/stream`) are registered as request handlers and are **not** in the 27-tool list. A model does not pick them from `tools/list`, so they are only mentioned here where a tool description points at them (for example `generate_sales_report` and `list_recent_events`).

The server instructions string already explains several of the relationships below (especially the Tasks fallback). But it is one long paragraph, and at call time the model chooses from 27 separate tool definitions, titles and schemas, so each tool's own description has to carry its own "when to use me, and when not to".

## Overlap and confusion clusters

Each cluster lists the tools, why a model might mix them up, what already keeps them distinct (or where the descriptions are weak), and optional proposals. **Wording** proposals change only a tool's description or title; **structural** proposals change the inventory (merge, remove or rename) and need your decision first.

### 1. Reporting and sales numbers

Tools: `answer_business_question`, `get_sales_summary`, `compare_designs`, `generate_sales_report`, `start_sales_report`, `get_report_status`, `approve_report`.

Why a model might confuse them:

- **"What were my sales this year?"** can plausibly be answered by four tools: `answer_business_question` (named query), `get_sales_summary` (chart with totals), `start_sales_report` (durable annual report) or `generate_sales_report` (same report as an MCP task). All four descriptions promise revenue or sales totals in PKR.
- **`get_sales_summary` and `answer_business_question` actually overlap.** `get_sales_summary` groups totals by `month`, `product` or `customer`, and the source reuses the same reviewed SQL as `answer_business_question`'s `monthly_revenue`, `top_products` and `best_customers` questions. `get_sales_summary` says "Use it for questions about revenue, best-selling products or best customers", while `answer_business_question` lists those same three question names. Only `get_sales_summary` shows a chart widget.
- **Two report entry points.** `generate_sales_report` (Tasks version, up to 24 months, returns a task handle) and `start_sales_report` (fallback, one calendar year, returns a run ID) start the same Workflow. The server instructions explain the difference, but each tool's definition is visible side by side. If a client does not support Tasks and the model calls `generate_sales_report`, it gets a recoverable error telling it to use `start_sales_report`; that costs a wasted call (and on Tasks-capable clients the choice is still ambiguous).
- **`compare_designs`** takes the same `question` enum as `answer_business_question`, so a model may think it is an analytical tool. Its description ("Run one named question against flat sales staging data and normalized company-scoped tables") does not say it is for checking the two data designs agree, and its shared input schema (`BusinessQuestionSchema`) has no description on `question` at all.
- **`get_report_status`** is the only way to check a `start_sales_report` run, but its description only mentions `runId` from `start_sales_report`; it does not say it also works with the `taskId` from `generate_sales_report` (they are the same ID). Tasks clients are told to use `tasks/get`.
- **`approve_report`** is clearly distinct (admin, destructive, confirmation form). Low confusion risk.

What keeps them distinct now: `get_sales_summary` is capped, chart-first and only 3 groupings; `answer_business_question` is text-first and covers 10 named questions; `start_sales_report` / `generate_sales_report` are long-running, durable and require approval; `compare_designs` returns flat-vs-normalized differences and anomalies.

Optional proposals:

- **(Wording, R1)** Add one sentence each to `get_sales_summary` and `answer_business_question` saying when to pick which: for example, use `get_sales_summary` when the user would benefit from a chart and one of the three groupings fits; use `answer_business_question` for the other named questions or when numbers as text/rows are enough. Optionally describe `question` in `compare_designs` ("a named question from the same list as answer_business_question; this compares the two designs, it does not replace answer_business_question").
- **(Wording, R2)** In `start_sales_report`, say explicitly "use this on clients without the MCP Tasks extension; on Tasks clients use `generate_sales_report`" (and keep the existing reverse pointer in `generate_sales_report`). In `get_report_status`, mention it accepts the `runId` from `start_sales_report` or the `taskId` from `generate_sales_report`.
- **(Wording, R3)** In `compare_designs`, state that it is for verifying data-design agreement, not for answering business questions; if you prefer, hide it from general users in a later step, but keep it for now (it is a teaching/verification tool from step 5).
- **(Structural, R4 — optional)** Remove `compare_designs` from the production tool surface, or keep it. It is pinned in `EXPECTED_TOOLS` and `READ_ONLY_TOOLS`, referenced in the README and likely in prompts, and only you can decide whether clients should still see a data-design verification tool. Recommendation: **keep** unless the evals show it being picked for ordinary questions.
- **(Structural, R5 — optional)** Merge `start_sales_report` into `generate_sales_report` (or the reverse) with one tool that detects Tasks support and returns a task handle or a run ID. Recommendation: **keep both**. The result shapes differ (`CreateTaskResult` versus a structured `{ runId, ... }`), `generate_sales_report` deliberately has no output schema (see the contract test comment), and one tool doing two result protocols is more confusing for clients than two clearly labelled ones.

### 2. Orders, drafts and imports

Tools: `create_order`, `add_to_draft`, `view_draft`, `submit_draft`, `clear_draft`, `list_orders`, `bulk_import_orders`, `get_import_status`.

Why a model might confuse them:

- **Two ways to create an order.** `create_order` saves an order in one transaction; `add_to_draft` → `submit_draft` builds the same order over several calls through the user's Durable Object draft. Both say the customer and products must already exist. A model with all details in hand might start a draft instead of calling `create_order` (or vice versa when the user is still deciding). `create_order` says "Use it only when the user asks to create or save an order and has given the customer and the products"; `add_to_draft` says "an order can be built over several calls" but does not say "prefer `create_order` when you already have everything".
- **`view_draft` versus `list_orders`.** "Show my orders" means saved orders (`list_orders`); `view_draft` shows only the unsigned draft (or `draft: null`). Names are close, descriptions are distinct.
- **`bulk_import_orders` versus `create_order` / `add_to_draft`.** "Add these orders" could match any of the three; only `bulk_import_orders` takes CSV text with a fixed header and returns an `importId`. Its description is specific about CSV and limits.
- **`get_import_status` versus `get_report_status` and `view_draft`.** All are "check something" reads with an ID argument, and the names do not name the kind of job. `get_import_status` says it checks "a bulk order import that you started" and only shows the caller's own imports; `get_report_status` says "a sales report run". They are clear once read, but easy to swap when the model is pattern-matching from a previous call's ID.

What keeps them distinct now: the draft tools operate on the per-user Durable Object (`view_draft` needs no arguments), `create_order` returns the order-form widget, and the import tools are the only ones mentioning CSV, batches of 50 and spreadsheet row numbers.

Optional proposals:

- **(Wording, O1)** Add one sentence to `create_order` and `add_to_draft`: "If the user has already given the customer and items, use `create_order` in one call; use the draft tools when the order is being assembled over several turns or the user wants to review it before saving."
- **(Wording, O2)** In `get_import_status` (and optionally its title, "Get order import status"), add "not for sales reports; use `get_report_status` for a report run" and name the `importId` from `bulk_import_orders`. In `get_report_status`, mirror the pointer.
- **(Structural, O3 — optional)** Rename `get_import_status` to `get_order_import_status`. Clearer at a glance, but it breaks the contract test lists, README references, prompts and any saved eval expectations, and older clients or notes may still use the old name. Recommendation: try the wording fix first; rename only if the evals show real mix-ups.

### 3. Policy, catalog and reference lookups

Tools: `search_sales_policy`, `find_products`, `describe_schema`, `answer_business_question`, `compare_designs`, and the admin write `add_policy_document`.

Why a model might confuse them:

- **`search_sales_policy` versus `answer_business_question`.** "What is our discount policy?" belongs to `search_sales_policy` (vector search, cites document and line, abstains); "What was our revenue by category?" belongs to `answer_business_question`. The name "answer_business_question" is broad enough to attract policy questions, and "policy" could be misread as company rules about anything. Both descriptions are fairly clear ("sales policies (discounts, returns, credit terms) by meaning" versus "a named reviewed query ... monthly_revenue, ..."). Low-to-medium risk; one cross-reference each would close it.
- **`find_products` versus sales questions.** "Find our best product" or "which product sells best?" is a sales question (`get_sales_summary` / `answer_business_question`), not a catalog search. `find_products` says "from a description of what the user needs" and returns name, price and similarity; it is the tool to use before `create_order` or `add_to_draft` to get a product ID. Adding "not sales rankings" would help.
- **`describe_schema`.** Says "List sales tables, columns, types ... accepts no SQL", so low risk; the word "describe" could be confused with describing a product or policy, but the title "Describe sales schema" is specific.
- **`add_policy_document` versus `update_company_playbook`.** This is a real overlap and both are admin-only, destructive-or-not writes of company prose that shapes what the model sees. `add_policy_document` writes policy documents (discounts, returns, credit terms) that become searchable passages for `search_sales_policy`. `update_company_playbook` writes sales targets, product terms and sign-off steps that become the `company-playbook` skill. Both mention "policy" or "playbook" and both are called "company" text. A model asked to "update our return policy" could reasonably reach for either.

What keeps them distinct now: each tool's description gives its own content types and return shape; `add_policy_document` requires a `# Title` heading and one rule per line, while `update_company_playbook` takes three named free-text fields.

Optional proposals:

- **(Wording, P1)** Add short cross-references: in `search_sales_policy`, "for sales numbers use `answer_business_question` or `get_sales_summary`"; in `answer_business_question`, "for policy text use `search_sales_policy`"; in `find_products`, "for sales performance of a product use `answer_business_question` / `get_sales_summary`".
- **(Wording, P2)** In `add_policy_document`, say "this changes what `search_sales_policy` finds; to change the company playbook skill (sales targets, product terms, sign-off steps) use `update_company_playbook`". Add the reverse pointer to `update_company_playbook`.
- **(Structural, P3 — optional)** Keep all three read-only lookup tools separate; merging vector search over policy documents with catalog search would mix two different data sets and citations. Recommendation: **keep as is** (wording only).

### 4. Company and admin

Tools: `list_my_companies`, `get_company_settings`, `update_company_settings`, `update_company_playbook`, `list_company_members`, `invite_member`, `remove_member`, `add_policy_document`.

Why a model might confuse them:

- **`update_company_settings` versus `update_company_playbook`.** Both are admin-only, destructive writes that return `CompanySettingsSchema` and both talk about "company settings" / "company playbook". Read carefully, `update_company_settings` covers currency, fiscal year start and thresholds, and `update_company_playbook` covers sales targets, product terms and sign-off steps. A model that mixes them gets a schema error on unknown fields (recoverable), but could also pick the wrong one when the user says "change our company settings" and means the playbook text, or "update our playbook" and means a threshold. `get_company_settings` returns both the settings and the playbook, which blurs the boundary further.
- **`list_my_companies` versus `list_company_members`.** "List companies" versus "list members of my company"; similar names and both return people/organisation information. `list_my_companies` is readable by any user (and is about which company this connection speaks for, with reconnect guidance); `list_company_members` is admin-only and lists people, emails and roles. A model asked "who is in my company?" might try `list_my_companies` first.
- **`invite_member` / `remove_member`.** Clear as a pair; nothing else invites or removes people.
- **`get_company_settings`.** Read-only and safe; low risk of confusion with `get_sales_summary` except both start with "get".

What keeps them distinct now: role checks and scope challenges (admin scope on the admin tools) are enforced per call, and titles name "settings" versus "playbook" versus "members".

Optional proposals:

- **(Wording, C1)** Add one line to each of `update_company_settings` and `update_company_playbook`: "This tool does not change the playbook; use `update_company_playbook` for sales targets, product terms and sign-off steps" and the reverse ("This tool does not change currency, fiscal year or thresholds; use `update_company_settings`"). Optionally include the same split in `get_company_settings`' description.
- **(Wording, C2)** In `list_my_companies`, add "to list the people in this company use `list_company_members` (admin only)"; in `list_company_members`, add "not the companies you belong to; use `list_my_companies` for those".
- **(Structural, C3 — optional)** Keep the admin tools separate. One combined "update company profile" tool would make the destructive confirmation and argument set harder to reason about and would break the contract tests and README; merging is not recommended.
- **(Keep as is, C4)** Keep `invite_member` and `remove_member` unchanged; no overlap beyond their obvious pair.

### 5. Events and status ("what's new?")

Tools: `list_recent_events`, `list_orders`, `get_import_status`, `get_report_status`, `view_draft` (and `tasks/get` from the Tasks extension, which is not a tool).

Why a model might confuse them:

- **"What's new?"** has several plausible answers: recent company events (`list_recent_events`), the newest orders (`list_orders`, newest first), the current draft (`view_draft`), or the progress of a running import/report (`get_import_status` / `get_report_status`). `list_recent_events` is the event feed: only `order.created` and `sales.threshold_reached`, with stable event IDs and trusted/untrusted guidance. Its description already says it is a fallback for clients without the Events extension and suggests `list_orders` or a report afterwards. That is good, but the first words "Fallback for clients that do not support the MCP Events extension" assume the model knows whether its client supports Events; a model on a client without Events may skip it because "fallback" sounds like a second choice, or on a client with Events call it anyway instead of using `events/poll`. The description also does not say "if the user wants the newest orders, use `list_orders`" as directly as it could.
- **`get_import_status` versus `get_report_status`.** Both are status checks on a background job started by the same user in the same company, both take an ID, and both have "get ... status" names. Their descriptions distinguish import versus report, but the error messages and ID names (`importId` versus `runId`) are the only other clues.
- **`view_draft`** sounds like a read of something in progress but is only the per-user order draft; it does not show saved orders or background jobs. Its description is short ("Show the signed-in user's draft order, or draft: null when there is none"), which is accurate but has no "not saved orders" pointer.

What keeps them distinct now: `list_recent_events` is the only tool returning event objects with event IDs; `view_draft` takes no arguments; the status tools require IDs from their matching start tools and only show the signed-in user's own jobs.

Optional proposals:

- **(Wording, E1)** In `list_recent_events`, say "returns recent company events (`order.created`, `sales.threshold_reached`), not a list of orders; for orders use `list_orders`". Optionally clarify "on clients that support the Events extension, use `events/poll`; otherwise call this tool" and make it sound like a normal choice rather than only a fallback.
- **(Wording, E2)** In `get_import_status` and `get_report_status`, name the start tool in the title or first sentence ("Check an order import started by `bulk_import_orders`" / "Check a sales report started by `start_sales_report` or `generate_sales_report`") so a model with an ID from one job does not try the other tool. This switches from "status" to "which ID do I have" instead of pattern-matching on "get_..._status".
- **(Wording, E3)** In `view_draft`, add "This is only the in-progress draft; saved orders are listed with `list_orders` and do not appear here."
- **(Structural, E4 — optional)** Keep all five tools. Removing `list_recent_events` would break clients without the Events extension, and merging the status tools would mix two different job tables and permissions. Recommendation: **keep as is** (wording only).

### 6. Other observations

- **Widgets help disambiguate.** The six widget-linked tools (`list_orders`, `get_sales_summary`, `create_order`, `generate_sales_report`, `start_sales_report`, `get_report_status`) are visually distinct in hosts that render MCP Apps, but text-only clients see only titles and descriptions, so wording still matters.
- **The server instructions string is long.** It explains most relationships (Tasks fallback, PKR currency, no SQL, no company ID input), but a model may not reread all of it per call. Consider a later, separate decision about trimming it; nothing in this review requires changing it. (If you ever do change architecture rules or `ARCHITECTURE.md`, change the rule and the code it governs in separate changes.)
- **Annotation consistency looks good:** the 14 read-only and 5 destructive lists in `test/mcp-contract.spec.ts` match the source registrations. No overlap proposals touch annotations.

## What the manual pass showed (2026-12-30)

Evidence from [`manual-pass.md`](manual-pass.md): all 30 prompts were run by hand in **claude.ai** (29 Pass, 1 N/A / fallback) and in **ChatGPT** (29 Pass, 1 N/A / fallback), 60 prompt runs in total.

- **Tool selection:** every prompt called its expected tool in both clients. P21 attempted `generate_sales_report` as expected; both clients lack the MCP Tasks extension, so it returned `N/A / fallback` and offered `start_sales_report` (R2, R5).
- **No observed mix-ups** in any of the clusters above: `get_sales_summary` vs `answer_business_question` (R1), `create_order` vs `add_to_draft` (O1), `get_import_status` vs `get_report_status` (O2, E2), `search_sales_policy` / `find_products` vs sales questions (P1), `add_policy_document` vs `update_company_playbook` (P2), `update_company_settings` vs `update_company_playbook` (C1), `list_my_companies` vs `list_company_members` (C2), `list_recent_events` vs `list_orders` (E1), and `view_draft` vs `list_orders` (E3). No new confused tool pair appeared.
- **`compare_designs` (R3, R4):** called only for P11 in both clients; the first claude.ai run revealed a real server permission bug (`permission denied for schema staging`), fixed in migration `0018_compare_designs_staging_access.sql`. There is no evidence that the tool is picked for ordinary business questions, so keep it.
- **Confirmation flows:** `approve_report` showed an elicitation form in both clients (claude.ai completed approval on the real run; ChatGPT's own safety check blocked publishing and also blocked the P24 playbook update). `clear_draft` and several other gated tools completed via the plain-call fallback in claude.ai, while `update_company_settings` and `remove_member` showed elicitation forms in ChatGPT. These are client differences, not tool-definition faults.
- **Widget rendering:** `sales-chart.html`, `orders-table.html`, `order-form.html` and `task-status.html` all rendered in both clients on prompts with matching data; empty-data periods correctly produced no chart.
- **Text summary gap (P14):** `list_company_members` returns only the member count in `content[0].text`, with name/email/role in `structuredContent`. ChatGPT displayed the full row; claude.ai displayed only the count and inferred "owner" from an earlier `list_my_companies` answer. A wording change here would affect the tool's text content, not its name or schema.

Conclusion from the evidence: **no structural change is justified** (keep all 27 tool names and the current inventory, K1). Only wording clarifications remain optional, and the learner decides which (if any) to apply.

## Proposals that are safe wording changes

These only clarify descriptions or titles; they keep the 27-tool contract intact. They still require editing `src/index.ts` (which only the learner's Claude should do, in a new commit) and re-running the typecheck and tests. None are done yet.

- **R1** Clarify `get_sales_summary` versus `answer_business_question`, and describe `compare_designs`'s shared `question` input.
- **R2** State the Tasks/non-Tasks split in `start_sales_report` and `get_report_status`.
- **O1** Clarify `create_order` versus `add_to_draft`/`submit_draft`.
- **O2** Add cross-references to `get_import_status` and `get_report_status`.
- **P1** Cross-reference `search_sales_policy`, `answer_business_question`, `get_sales_summary` and `find_products`.
- **P2** Cross-reference `add_policy_document` and `update_company_playbook`.
- **C1** Cross-reference `update_company_settings` and `update_company_playbook`.
- **C2** Cross-reference `list_my_companies` and `list_company_members`.
- **E1–E3** Clarify `list_recent_events`, the two status tools and `view_draft` (including the "what's new?" case).

## Structural changes that need the learner's decision

These change tool names or the inventory, so they affect existing clients, `test/mcp-contract.spec.ts` (`EXPECTED_TOOLS`, `READ_ONLY_TOOLS`, `DESTRUCTIVE_TOOLS`, `WIDGET_TOOLS`), the server instructions string, README references, prompts and any saved eval expectations.

- **R4** Remove or keep `compare_designs` in the production tool surface.
- **R5** Merge the two report entry points (`start_sales_report` / `generate_sales_report`) or keep both. Recommendation: keep both with wording.
- **O3** Rename `get_import_status` to `get_order_import_status` (or keep). Recommendation: wording first.
- **C3** Merge company settings/playbook update tools (not recommended) or keep separate.
- **E4** Merge or remove the status/event tools (not recommended) or keep separate.
- **K1** A "no structural change" option: keep all 27 tools and names as they are, apply only the wording clarifications after the evals confirm which ones matter.

## Decisions for the learner

Decisions recorded on 2026-12-30 after the 30+30 manual pass: keep all 27 tools and names unchanged, with no wording edits applied.

| ID | Cluster | Proposal (merge/rename/remove/keep) | Why | Learner decision |
| --- | --- | --- | --- | --- |
| R1 | Reporting | Keep tools; clarify wording (`get_sales_summary`, `answer_business_question`, `compare_designs`) | `get_sales_summary` and `answer_business_question` share SQL and both claim revenue/top-product/best-customer questions; `compare_designs` reuses the same `question` enum | Keep as is (no change) |
| R2 | Reporting | Keep both report entry points; clarify wording in `start_sales_report` and `get_report_status` | `generate_sales_report` (Tasks) and `start_sales_report` (fallback) start the same Workflow; Tasks clients may call the wrong one, and non-Tasks clients get an error from `generate_sales_report` | Keep as is (no change) |
| R3 | Reporting | Keep `compare_designs`; clarify wording (or hide/remove) | It is a data-design comparison tool, not a business query tool; its description does not say that | Keep as is (no change) |
| R4 | Reporting | Remove or keep `compare_designs` (structural) | No live evidence yet that it hurts; removing breaks contract tests, README and prompts. Recommendation: keep | Keep as is (no change) |
| R5 | Reporting | Merge `start_sales_report` and `generate_sales_report` or keep both (structural) | Two entry points for one Workflow, but different result protocols (task handle vs structured run ID) and no output schema on the Tasks tool. Recommendation: keep both | Keep as is (no change) |
| O1 | Orders/drafts | Keep tools; clarify `create_order` versus `add_to_draft`/`submit_draft` | Two valid paths to save an order; the model needs a rule for when to use each | Keep as is (no change) |
| O2 | Orders/imports | Keep tools; clarify `get_import_status` versus `get_report_status` | Both are "get ... status" by ID; descriptions are clear but cross-references are missing | Keep as is (no change) |
| O3 | Orders/imports | Rename `get_import_status` to `get_order_import_status` or keep (structural) | Clearer name, but breaks the 27-tool contract, README, prompts and saved eval expectations. Recommendation: keep unless evals show mix-ups | Keep as is (no change) |
| P1 | Policy/catalog | Keep tools; cross-reference `search_sales_policy`, `answer_business_question`, `get_sales_summary`, `find_products` | "Business question" and "policy" are broad labels; a model could send policy questions to sales tools or sales questions to policy/catalog search | Keep as is (no change) |
| P2 | Policy/admin | Keep tools; cross-reference `add_policy_document` and `update_company_playbook` | Both write company prose that shapes answers; "policy" and "playbook" are easy to confuse | Keep as is (no change) |
| P3 | Policy/catalog | Keep all three lookup tools separate (keep as is) | Merging policy search and catalog search would mix two data sets and citation formats | Keep as is (no change) |
| C1 | Company/admin | Keep tools; cross-reference `update_company_settings` and `update_company_playbook` | Both are admin-only destructive updates returning the same settings shape; fields are disjoint but names overlap | Keep as is (no change) |
| C2 | Company/admin | Keep tools; cross-reference `list_my_companies` and `list_company_members` | Similar names; one lists your companies and reconnect guidance, the other is admin-only and lists people | Keep as is (no change) |
| C3 | Company/admin | Keep admin tools separate (keep as is) | Merging would complicate confirmation and arguments and break contract tests | Keep as is (no change) |
| C4 | Company/admin | Keep `invite_member` and `remove_member` as is | Clear pair with no overlap | Keep as is (no change) |
| E1 | Events/status | Keep `list_recent_events`; clarify wording ("events, not orders"; when to use Events extension instead) | "What's new?" could be answered by events, newest orders, the draft or a job status; "fallback" wording may make the model skip or misuse it | Keep as is (no change) |
| E2 | Events/status | Keep status tools; clarify wording to name the start tool in each | `get_import_status` and `get_report_status` both check one user's background job by ID | Keep as is (no change) |
| E3 | Events/status | Keep `view_draft`; clarify wording ("only the draft, not saved orders") | Short description could be mistaken for a general view of in-progress work | Keep as is (no change) |
| E4 | Events/status | Keep all event/status tools separate (keep as is) | Removing `list_recent_events` would break non-Events clients; merging status tools mixes different job tables and permissions | Keep as is (no change) |
| K1 | Whole tool set | Keep the 27-tool inventory and names unchanged; apply wording clarifications only (keep as is) | Contract test pins every name; README, prompts and evals reference them; no live eval evidence yet justifies a structural change | Keep as is (no change) |

## How to use the eval results

After `npm run evals` runs the 30 prompts against the server, this review stops being a guess and becomes an evidence-based record:

1. For every prompt where the model called the wrong tool (or called several tools before the right one), note the prompt, the expected tool and the tool(s) actually called. Add a short row to a "What the evals showed" list or to the cluster it belongs to.
2. Add any **new tool pair** the evals reveal as confused, even if it is not in the clusters above.
3. Update the affected decision rows with that evidence (for example, "seen in 3 of 30 prompts" or "not seen in the 30 prompts"), but **leave the decision itself to you** — this document only proposes.
4. Mark wording fixes that are still worth doing, and structural changes only if the evidence is strong enough for you to accept the contract-test, README and prompt updates they require.
5. Re-run the evals after any wording change you approve, and compare the scores.

## Caution before changing anything

- **Do not rename or remove a tool lightly.** Existing clients may call it by name, and `test/mcp-contract.spec.ts` pins the 27 tool names, the 14 read-only tools, the 5 destructive tools and the 6 widget links. Step READMEs, `docs/`, prompts and saved eval expectations also refer to these names. A rename means updating all of them together.
- **Let the learner decide every structural change.** Do not merge or remove tools on the server's behalf; present evidence and options, then wait.
- **One rule, one change.** If a change touches `ARCHITECTURE.md` or `scripts/check-architecture.sh` (or any other architecture rule), change the rule and the code it governs in separate changes, not the same one.
- **No live calls in this review.** This document made no API calls, no schema changes and no code edits; it is a decision aid only.
- **Where learner write-ups go.** Keep your decisions and eval findings in this file or your step's `NOTES.md`; do not edit step `README.md` files or other bootcamp-owned files in your fork.
