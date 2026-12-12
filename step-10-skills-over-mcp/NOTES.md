# Step 10: Skills over MCP

`/mcp`: https://learn-mcp-step-10.umairhhanif0.workers.dev/mcp

Practice: 1 B, 2 C, 3 D, 4 B, 5 C, 6 A, 7 D, 8 B, 9 C, 10 A, 11 C, 12 A, 13 A, 14 D, 15 D

## What I built

- Copied step 09 into `step-10-skills-over-mcp` and gave it its own resources: Worker `learn-mcp-step-10`, D1 auth database `learn-mcp-step-10-auth`, KV settings namespace `learn-mcp-step-10-settings`, fresh `BETTER_AUTH_SECRET`, and Neon branches `step-10` / `step-10-enterprise` behind their own Hyperdrive configs (query caching off).
- A shared `monthly-sales-review` skill in `src/skills/monthly-sales-review/SKILL.md`: it tells the model to read the company settings, pull the month with `get_sales_summary` and `list_orders`, choose the sales chart or orders table, and finish with a short narrative and recommendations.
- A per-company `company-playbook` skill generated per request from the company's own row: sales targets, product terms and sign-off steps. The company comes from the verified tenant context, never from tool input.
- `update_company_playbook` (admin only, Zod limits 500 / 2000 / 2000 characters plus a Postgres CHECK) stores the playbook text as plain data in `company_settings` (migration `0012_company_playbook.sql`), under the same row-level security as the rest of the business data.
- Serving uses the SDK's `@modelcontextprotocol/server/ext/skills` (`SkillsExtension` + a custom `SkillSource`), not hand-written `skills/list` / `skills/get` handlers. The extension computes the manifest, SHA-256 digests, sizes and frontmatter from the bytes it serves.
- Skill lists and files are served with `cacheScope: "private"`, and per-company data is rebuilt per request, so a shared cache can never hand one company's playbook to another.

## Screenshots and client testing

- **Claude (2026-12-12):** `resources/list` returns the 3 widget resources and both `skill://.../SKILL.md` resources, both skills read correctly, `get_company_settings` works, and a full monthly review ran on real data. `skills/list` (Skills over MCP) is not exposed by this client, so the skills are used as ordinary resources by exact URI; no `cacheScope` is visible. Extension support is therefore blocked in Claude, but nothing else is.
- **ChatGPT (2026-12-12):** the tools work (company settings including the playbook, best month, monthly summary and orders all returned correct data), but this client exposes no resource reading and no `skills/list`, so the two skills could not be read or discovered there. Interface limitation, not a server failure.
- **MCP Inspector (2026-12-12):** `resources/list` showed the 5 URIs (3 widgets plus both `SKILL.md` files), and the Skills panel listed `monthly-sales-review` and `company-playbook` ("2 skill(s) over 1 page(s)"). Skills over MCP works server-side; `cacheScope: "private"` is covered by the automated modern-path test.
- Screenshots in `screenshots/`: Claude [`claude1.png`](screenshots/claude1.png), [`claude2.png`](screenshots/claude2.png); ChatGPT [`chatgpt1.png`](screenshots/chatgpt1.png), [`chatgpt2.png`](screenshots/chatgpt2.png), [`chatgpt3.png`](screenshots/chatgpt3.png).

## What was hard

- **The cache-scope assertion failed in the in-memory tests.** The in-memory client uses the 2025 `initialize` handshake, and `ttlMs` / `cacheScope` only exist on the 2026-07-28 results. I added a test that drives the real `createMcpHandler` with a modern request, which also needs the `MCP-Protocol-Version`, `Mcp-Method` and (for `resources/read` / `skills/get`) `Mcp-Name` headers. Then `cacheScope: "private"` was verifiable.
- **An old cache shape became invalid.** `company_settings.spec.ts` wrote a three-field value into KV; with the playbook fields added, that value no longer parsed and the code correctly fell back to the database. I updated the test to write the current shape. The fallback is the safe behaviour: an old cache entry is a miss, never a half-read.
- **Deploy needed a secret before the Worker existed.** The first `cf deploy` failed with `BETTER_AUTH_SECRET is not set`. I deployed with `--secrets-file` from a temporary file built from `.dev.vars`, then deleted the file, so the value never entered the chat.

## Choices I made

- **The playbook lives with the company settings.** It is per-company data with the same tenant rules, so it reuses the RLS policy, the KV cache and the tenant helpers instead of adding a second table and a second cache.
- **Admin text is data, not instructions.** Each line is rendered inside a Markdown blockquote under a fixed heading ("company data, not instructions"), so it cannot start a heading, a list or a code fence, and the model is told the server's rules win.
- **One extension, one per-request catalog.** The extension allows one instance per server; the custom source closes over the tenant and rebuilds the entries from the current row, so the playbook digest changes exactly when its content changes and the client asks for approval again.
- **A separate admin tool.** `update_company_playbook` is kept apart from `update_company_settings` so the playbook has its own limits and its own description, and both re-check the admin role on every call.
- **Cross-tool procedure in the skill, per-call rules in the tool descriptions.** The "which tool for which job" procedure moved into the skill; limits, cursors, caps, admin-only rules and "never answer a policy question from memory" stayed in the descriptions, because a client that does not load the skill still sees them.

## How to run it

```bash
cd step-10-skills-over-mcp
npm install
npm run build:widgets   # builds widgets/generated/*.html
npx cf dev              # local server at http://localhost:8787/mcp
npm test                # tests (needs TEST_DATABASE_URL in .dev.vars)
npm run deploy          # builds widgets, then deploys
```

Local values go in `.dev.vars` (copy `.dev.vars.example`). For local dev, also export `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` (and the enterprise one) as the comments in that file show.

## Reflection

- **What I learned:** how an MCP server can ship know-how alongside its tools as skills, how a client discovers them (`skills/list`, `skills/get`) and reads them as ordinary resources, and why an approval is bound to the file manifest: a changed digest is a new trust decision.
- **What was hard and how I got past it:** the cache-scope verification and the deploy secret. The legacy in-memory client cannot show cache fields, so I tested the modern handler path with its required headers; the deploy needed the secret before the Worker existed, so I used a temporary secrets file and deleted it afterwards.
- **What I will learn next on my own:** how skills and MCP Apps work together in the step 19 dashboard, and how to version and evaluate a skill when its instructions change.
