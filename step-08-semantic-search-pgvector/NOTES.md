# Step 08: Search by Meaning with pgvector

`/mcp`: https://learn-mcp-step-08.umairhhanif0.workers.dev/mcp

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 A, 7 D, 8 B, 9 C, 10 D, 11 D, 12 C, 13 C, 14 A, 15 A

## What I built

- Copied step 07 into `step-08-semantic-search-pgvector` and gave it its own resources: D1 auth database, KV settings namespace, two Hyperdrive configs (query caching off), Neon branches `step-08` and `step-08-enterprise`.
- Added the `AI` binding and embedded policy passages and product descriptions with `@cf/baai/bge-m3` (1,024 dimensions).
- New migration `0009_search_by_meaning.sql`: `vector(1024)` columns, `policy_documents` and `policy_passages` tables, one passage per rule, forced row-level security.
- Migration `0010_product_embedding_model.sql`: model column on products.
- Two search tools: `search_sales_policy` (cites document and line, abstains below the threshold) and `find_products` (search by meaning). Admin-only `add_policy_document`.
- Shared code in `src/policy-search.ts` and `src/retrieval-eval.ts`; Node embedding helper in `scripts/node-embeddings.ts`; `npm run embed` loads documents and products.
- Eval set `evals/retrieval.json` (12 questions, 6 per company) and `npm run eval:retrieval`; CI gate in `test/retrieval-eval.spec.ts`.
- Compared word search with meaning search for product codes; decided exact `product_id` lookup is the right tool, so no hybrid search was added.
- Prompt 8: `EXPLAIN` showed a sequential scan at this size, so added migration `0011_vector_index.sql` (HNSW) and explained when it starts to matter.
- Deployed the Worker and tested it with two companies in Claude and ChatGPT.
- Found and fixed a real bug: `forTenant` ignored the router's target and always used the shared database, so an enterprise company saw no passages. Now it uses `target`.

## Retrieval eval

- Real `bge-m3`: 10/10 answered questions found in the top three, 2/2 off-topic questions abstained.
- CI test embedder: 7/10 found, 2/2 abstained (gate: 70% found, 100% abstained).
- Threshold: 0.5 with `bge-m3`, 0.3 with the test embedder.

## Costs and index (prompt 8)

- 9 passages: `EXPLAIN` shows `Seq Scan` + `Sort`; no index needed.
- 10,000 synthetic passages: 18.3 ms scan vs 0.19 ms HNSW index scan.
- Storage per 1,000 passages: ~13.5 MB (vectors ~4.1 MB, HNSW ~7.8 MB, heap + keys ~0.6 MB) ≈ $0.005/month on Neon.
- Workers AI `bge-m3`: $0.012 per million tokens; ~$0.0004 per 1,000 embedded passages.

## Company test results

- Shared demo company: "What discount can a new customer get?" → 15%, cited from discounts line 3.
- Enterprise demo company: same question → 10%, its own rule.
- Off-topic question (shipping to Antarctica) → abstained in both.

## Submission checklist

- [x] Code for this step is in `step-08-semantic-search-pgvector/` (not pushed yet)
- [x] Fork is synced with the bootcamp repo
- [x] No secrets are committed (`.dev.vars` is git-ignored; only `.dev.vars.example` is added)
- [x] The server is deployed to my own Cloudflare account and the `/mcp` URL works
- [x] `evals/retrieval.json` and `npm run eval:retrieval` exist, and these notes record found-in-the-top-three, abstentions and the threshold (no GitHub Action yet: the gate runs as `test/retrieval-eval.spec.ts` in `npm test`; the workflow is added in step 17)
- [x] Tenant isolation: passages and embeddings are under forced row-level security, and `test/rls.spec.ts` and `test/tenant-isolation.spec.ts` prove one company's search never returns another company's passage
- [x] Works in Claude and in ChatGPT (custom MCP server), tested with both demo companies after the routing fix
- [x] `claude.png` saved in this folder
- [x] `chatgpt.png` not saved yet: add it beside `claude.png` with a cited answer and an abstention
- [ ] Project defence recorded (up to five minutes) and its link added here
- [x] NOTES.md starts with this step's live `/mcp` URL
- [x] NOTES.md ends with three reflection lines
- [x] Tagged `step-08-done` and pushed
- [x] Submitted through the form, or my response there updated

## Challenges we faced

- **New resources for the copy.** Step 8 needed its own D1 database, KV namespace, Hyperdrive configs and two Neon branches, so an earlier step could not be broken by this step's migrations. Creating the enterprise Hyperdrive config and pointing it at the right branch took careful checking of hosts, users and pooling.
- **Embedding dimension had to match the model.** `bge-m3` returns 1,024 numbers, so every vector column had to be `vector(1024)`; a different size fails on insert.
- **One rule per passage.** Splitting policy files by blank lines gave passages holding several rules, so answers mixed them. We split by rule, which made the citations exact (document and line).
- **Choosing the threshold.** A threshold that is too high abstains on real questions; too low returns the nearest wrong rule. We tuned it on a fixed question set with the real model, and used a lower value with the test embedder for CI.
- **Deploy secret blocked the first deploy.** The Worker failed to start because `BETTER_AUTH_SECRET` was not set, and the secret could not be added because the Worker did not exist yet. `cf deploy --secrets-file` uploads the secret with the first version, which broke the loop.
- **Empty auth database.** The deployed D1 had no users or companies, so we signed up once and added membership rows for the two demo companies before testing.
- **The enterprise company returned nothing.** The database had the policy, the row was visible, and the similarity was high, but the deployed tool abstained. The cause was in `forTenant`: it worked out the right database with the tenant router and then passed the wrong connection string to `withClient`, so every query went to the shared database. Fixing that one line made the enterprise company return its own 10% rule.
- **Small tooling differences.** The shell on Windows does not accept `&&`, the Cloudflare CLI needs `--sql` for D1 queries and `--worker` for secrets, and tests take about nine minutes because each file creates and drops its own scratch database.

## Reflection

- What I learned: how search by meaning works end to end: embeddings from one model on both sides, one rule per passage, a threshold that lets a search abstain, and row-level security that keeps each company's passages apart.
- What was hard, and how I got past it: the enterprise company returned no results after deploy even though its database had the data. I checked the tenant table, the row-level security and the Hyperdrive hosts, and then found that `forTenant` computed the right database but passed the wrong connection string to `withClient`. Changing one line fixed it.
- What I will learn next on my own: I will read more about HNSW tuning and when an approximate index is worth its cost, and I will practise writing better eval questions so a change in retrieval is caught before users see it.
