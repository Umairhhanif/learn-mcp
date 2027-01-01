# Step 17 evals

`evals/prompts.json` is the eval set: 30 realistic prompts from Stockroom's sales manager and staff, each with the tool, arguments and widget a good response should produce. A few cases are marked `connector: true` for the short read-only run.

The automated part has two halves, both reading your staging server's live `tools/list`:

1. **Choice-only (`--choice`)** asks the Claude API which tool and arguments it would call for each prompt, without running anything. It compares the chosen tool and arguments with the expected ones, and checks the widget the staging server declares for the expected tool in `_meta.ui.resourceUri`.
2. **MCP connector (`--connector`)** attaches your staging server through the Messages API MCP connector and really runs the `connector: true` cases. It exposes only staging tools whose `annotations.readOnlyHint` is `true` (everything else is disabled), so write tools are never available. The connector returns no widgets, so widgets are checked in the manual pass.

The last part is the manual pass: use `manual-pass.md` in this folder in claude.ai, Claude Desktop and ChatGPT, and record pass or fail per client.

## Prerequisites

- Step 17 deployed and reachable as your staging server, with the sales tools and widgets working.
- In `.dev.vars` (never committed; see `.dev.vars.example`):
  - `STAGING_MCP_URL`: the full staging MCP URL, starting with `https://` and ending in `/mcp`.
  - `MCP_ACCESS_TOKEN`: an OAuth access token for that server. Get one with the MCP Inspector's **Quick OAuth Flow** against the staging `/mcp` URL. It expires, so get a fresh one if the script reports HTTP 401 or 403.
  - `ANTHROPIC_API_KEY`: an Anthropic API key. Live runs cost a little per run.
  - Optional `EVAL_MODEL`: defaults to `claude-haiku-4-5-20251001`.

If any of these is missing or still a placeholder, the script says which variable to fix and never prints its value.

## Commands

Run from the `step-17-testing-and-observability` folder:

- `npm run evals -- --validate` checks `evals/prompts.json` offline (30 cases, IDs `P01` to `P30`, required fields). Needs no key and no network.
- `npm run evals` runs both parts: choice-only, then connector.
- `npm run evals -- --choice` runs only the choice-only part.
- `npm run evals -- --connector` runs only the connector part.
- `npm run evals -- --case P05` (or `--case P01,P05`) runs only the named case(s), combined with any mode flag above. Useful while tuning one tool's description. The connector run only covers the `connector: true` cases (P01 to P10), so `--connector --case P15` stops with an error instead of reporting a pass.
- `npm run evals -- --help` prints usage.

The command exits 1 if any selected case failed and 0 if all passed.

## Expected arguments

`expected.args` in `prompts.json` is a match pattern, not necessarily the exact full input:

- An object requires every key in the pattern to exist and match; extra keys the model adds are ignored.
- An array must have the same length and order, matching item by item.
- Primitives match exactly.
- `{ "$contains": "text" }` matches a string containing `text`, ignoring case.
- `{ "$nonEmptyString": true }` matches any non-empty string.

On a mismatch the script reports the first path that differs, such as `items[0].quantity`.

## Results

Each run updates `evals/results.json` (full details) and `evals/results.md` (a readable table). Running only one mode keeps the other mode's section from the previous run if there was one. `results.json` never contains your API key or access token.

The connector run never exposes write tools and does not test widgets. Check widgets in the manual pass in claude.ai, Claude Desktop and ChatGPT, and record what each client showed.

## Zero-cost option

If you cannot spend on API calls right now, run the manual pass only and use the [Quratulain Zero-Cost AI Workflow](../../docs/quratulain-zero-cost-ai-workflow.md) for the rest of the step.

Never commit `.dev.vars`, tokens or API keys.
