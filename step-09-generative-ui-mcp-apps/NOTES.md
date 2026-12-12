# Step 09: Generative UI with MCP Apps

`/mcp`: https://learn-mcp-step-09.umairhhanif0.workers.dev/mcp

Practice: 1 A, 2 B, 3 C, 4 D, 5 A, 6 B, 7 D, 8 C, 9 B, 10 C, 11 D, 12 A, 13 D, 14 C, 15 A

## What I built

- Copied step 08 into `step-09-generative-ui-mcp-apps` and gave it its own resources: D1 auth database `learn-mcp-step-09-auth`, KV settings namespace `learn-mcp-step-09-settings`, Worker name `learn-mcp-step-09`, fresh `BETTER_AUTH_SECRET`, and Neon branches `step-09` / `step-09-enterprise` behind their own Hyperdrive configs.
- Compatibility check: `@modelcontextprotocol/ext-apps` 2.x peers on `@modelcontextprotocol/server` ^2, so its `registerAppTool` / `registerAppResource` helpers work with the bootcamp's SDK v2 server.
- Widget build: React widgets in `widgets/`, each bundled by Vite + `vite-plugin-singlefile` into one self-contained HTML file (`widgets/generated/`), because the chat iframe sandbox blocks outside scripts. `widgets/build.mjs` runs one build per widget so Rollup never splits shared React code into chunks that cannot be inlined.
- Screens: `ui://widgets/orders-table.html` (list_orders), `ui://widgets/sales-chart.html` (get_sales_summary), `ui://widgets/order-form.html` (create_order). Served as `resources` with mime type `text/html;profile=mcp-app`; each tool names its screen in `_meta.ui.resourceUri` and keeps its text summary for hosts without the apps surface.
- Widgets use the host's theme variables and fonts (`useHostStyleVariables`, `useHostFonts`), render untrusted data as text, and call tools back through the host (`app.callServerTool`), so the server re-checks the caller's company on every call.
- Test `test/widgets.spec.ts`: every screen is listed, served with the MCP App mime type, and self-contained; the three data tools point at the right screen.

## Screenshots

Testing in both clients, saved in `screenshots/`:

- Claude: [`claude_01.png`](screenshots/claude_01.png), [`claude_02.png`](screenshots/claude_02.png), [`claude_03.png`](screenshots/claude_03.png), [`claude_04.png`](screenshots/claude_04.png)
- ChatGPT: [`Chatgpt_01.png`](screenshots/Chatgpt_01.png), [`Chatgpt_02.png`](screenshots/Chatgpt_02.png), [`Chatgpt_03.png`](screenshots/Chatgpt_03.png), [`Chatgpt_04.png`](screenshots/Chatgpt_04.png)

## What was hard

- **Neon branch had more than one database.** When I copied the connection strings for the new `step-09` branch, the command stopped with "Multiple databases found" because an old test database was also in that branch. I fixed it by asking for `neondb` by name.
- **The widget build was not really self-contained.** My first build had three widgets in one Vite build. Rollup put React in a shared file, and the single-file plugin could not inline it, so the HTML pointed at a file that was not there. I changed the build to run once per widget, so each widget has nothing to split.
- **An old test was too strict.** The step 08 test expected the server to expose no resources at all. Now there are three widget screens, so the test failed. I changed it to check that only the static widget screens exist and that none of them shows another company's data.
- **The first deploy failed.** The Worker reads `BETTER_AUTH_SECRET` when it starts, but the secret could not be set before the Worker existed, and the Worker could not be created without the secret. I deployed with `cf deploy --secrets-file` using a temporary file that was deleted afterwards, so the secret value never went into the chat.

## Choices I made

- **Fixed screens, model chooses the tool.** Each tool has one screen (table, chart or form), and the model picks which tool to call. I did not let the model write HTML, because freshly written screens are hard to keep safe (book lesson 20.10). Step 19 is where screens are composed from approved parts.
- **Standard APIs only.** I used `@modelcontextprotocol/ext-apps` helpers (`registerAppTool`, `registerAppResource`, `useApp`) and nothing Claude-only or ChatGPT-only, so the same server works in both.
- **Self-contained widget bundles.** The iframe blocks outside scripts, so React and the CSS are inlined into each widget's HTML instead of loaded from a CDN.
- **Text is always behind the screen.** Every tool still returns a short text summary and `structuredContent`, so hosts without MCP Apps show a useful answer.
- **No token in the page.** Widgets call tools with `app.callServerTool`, and the host runs the call as the signed-in user, so the server checks the company on every call.
- **The host's look.** Widgets use the host's theme variables and fonts, with `light-dark()` fallbacks, instead of hard-coded colours.

## How to run it

```bash
cd step-09-generative-ui-mcp-apps
npm install
npm run build:widgets   # builds widgets/generated/*.html
npx cf dev              # local server at http://localhost:8787/mcp
npm test                # tests (needs TEST_DATABASE_URL in .dev.vars)
npm run deploy          # builds widgets, then deploys
```

Local values go in `.dev.vars` (copy `.dev.vars.example`). For local dev, also export `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` (and the enterprise one) as the comments in that file show.

## Reflection

- **What I learned:** how an MCP server can show a real screen in the chat, a `ui://` resource plus a tool that points to it, and how a widget calls a tool back through the host instead of holding a token itself.
- **What was hard and how I got past it:** the widget build and the deploy. The bundle was not self-contained, and the deploy needed a secret before the Worker existed. I fixed the build by running one build per widget, and the deploy by uploading the secret with the deploy from a temporary file I then deleted.
- **What I will learn next on my own:** how to design the screens the model can compose from approved parts (the step 19 dashboard), and how to test widgets in more clients than Claude and ChatGPT.

