# Step 01 notes: hello-world MCP server

Live server: https://learn-mcp-step-01.umairhhanif0.workers.dev/mcp

A minimal remote MCP server on Cloudflare Workers. It serves `/mcp` over
Streamable HTTP with Cloudflare's stateless `createMcpHandler` (from
`agents/mcp/server`) and MCP SDK v2 (`@modelcontextprotocol/server`). The
handler is created once at module level; a factory builds a fresh `McpServer`
and registers the `greet` and `get_time` tools on every request, so nothing
about a request is kept in module scope.

## Run locally

```powershell
cd step-01-hello-world
npm install
npm run dev            # wrangler dev -> http://localhost:8787/mcp
```

Test it with the MCP Inspector (in another terminal):

```powershell
npx @modelcontextprotocol/inspector
```

In the Inspector UI: transport `Streamable HTTP`, URL `http://localhost:8787/mcp`,
then Connect and use the Tools tab to list and call `greet` / `get_time`.

## Test

```powershell
npm test               # vitest, runs inside the Workers runtime
npm run typecheck      # wrangler types && tsc (type-check only; noEmit)
```

`test/greet-concurrency.spec.ts` sends 20 concurrent `tools/call` requests to
`greet` with different names and checks that each reply has its own name and id.
This is the evidence that the server keeps no per-request state in module scope.

## Deploy

```powershell
npx wrangler login     # once, opens the browser
npm run deploy         # wrangler deploy
```

The Worker is `learn-mcp-step-01` and deploys to
`https://learn-mcp-step-01.umairhhanif0.workers.dev`, so the MCP endpoint is
that URL plus `/mcp`.

## Connect a client

- Claude: Customize -> Connectors -> Add custom connector, paste the `/mcp`
  URL, sign-in method "No sign-in".
- ChatGPT: chatgpt.com/plugins -> Add custom MCP server, paste the URL,
  authentication "No authentication".
- Test prompt: "Use the greet tool to say hello to Umair."

## Things to know

- There is no auth yet: the endpoint is public, so anyone with the URL can call
  the tools. Auth arrives in step 4.
- Opening `/mcp` in a browser sends GET and returns "Method not allowed"; the
  stateless handler only serves POST. The bare URL without `/mcp` returns
  "Not found". Both are expected.

## Reflection

- **What I learned:** how to build a small remote MCP server on Cloudflare Workers. The handler is made once, but a new server with the tools is made for every request, so no request data is shared between users.
- **What was hard:** when I opened the URL in the browser I got "Method not allowed" and "Not found", and I thought the server was broken. I got past it by learning that the browser only sends GET, while the MCP endpoint needs a POST to `/mcp`, so I tested it with curl, the MCP Inspector and the chat apps instead. The test also failed at first because `localhost` needs a Host header, so I used `https://example.com/mcp` in the test.
- **What I will learn next on my own:** how to add sign-in and real data to the server, starting with auth in step 4, and how tools, resources and prompts work together in a bigger MCP app.

