# Step 02 notes: designing good tools

Live server: https://learn-mcp-step-02.umairhhanif0.workers.dev/mcp

The step-1 demo tools were replaced with a notes toolset: `list_notes`,
`get_note`, `create_note` and `delete_note`. Notes are stored in this step's own
Workers KV namespace, bound as `NOTES`, so they survive restarts and are shared
by every copy of the Worker. Each tool has a precise Zod input schema, an
`outputSchema`, structured content plus a short text summary, and annotations
(`readOnlyHint` on the read tools, `destructiveHint` on `delete_note`).

## Run locally

```powershell
cd step-02-tool-design
npm install
npm run dev            # wrangler dev -> http://127.0.0.1:8787/mcp
```

Local dev uses Miniflare's local KV, so it works before the real namespace exists.

## Test

```powershell
npm test               # vitest, runs inside the Workers runtime
npm run typecheck      # wrangler types && tsc (type-check only; noEmit)
```

## Deploy

```powershell
npx wrangler kv namespace create learn-mcp-step-02-notes   # paste the id into wrangler.jsonc
npm run deploy
```

The Worker is `learn-mcp-step-02` and the MCP endpoint is the deployed URL plus
`/mcp`.

## Connect a client

- Claude: Customize -> Connectors -> Add custom connector, paste the `/mcp` URL,
  sign-in method "No sign-in".
- ChatGPT: chatgpt.com/plugins -> Add custom MCP server, paste the URL,
  authentication "No authentication".

Opening `/mcp` in a browser shows nothing useful: it only accepts POST
JSON-RPC, while a browser sends GET. Use the MCP Inspector or a chat client.



## Bad tool vs good tool: why `get_note` is called correctly more often

The model never reads the code. It chooses a tool from what the tool definition
puts in front of it: the **name**, the **description**, the **input schema**, the
**annotations** and the **output schema**. `src/bad-tool-example.ts` is a
deliberately bad version of the notes read/write tool, kept out of the running
server so it can be read next to the good one in `src/index.ts`.

| | Bad: `note` | Good: `get_note` (and `create_note`) |
| --- | --- | --- |
| Name | `note`, a noun with no action | `get_note`, verb + object, in the user's words |
| Description | none | says what it does, what it returns, and when **not** to use it (`list_notes` first) |
| Input schema | `id?: string`, `data?: any` | `id: UUID` required; or `title` 1-120, `body` 1-10,000, `tags` ≤10 |
| Jobs per tool | two: reads when `data` is absent, writes when it is present | one each: a read and a write |
| Annotations | none, so the host assumes the worst | `readOnlyHint: true` on reads, `destructiveHint` on delete |
| Output | raw stored string, or `"ok"` | `outputSchema` + `structuredContent` + a short text summary |
| Failure | throws `ERR_404` | `isError` result saying what failed and what to try next |

**Why the good version gets picked more often**

1. **Its name and description are search keys.** Clients such as claude.ai load
   tools on demand by matching the user's words against tool names and
   descriptions. `note` matches nothing in particular; `get_note` plus a
   description that starts with "Read one note in full by its id" matches what a
   user actually says.
2. **Its description prevents wrong-tool calls.** "This does not search by
   title: if you don't know the id, call `list_notes` first" tells the model
   which sibling to use, so it stops guessing.
3. **Its schema refuses bad arguments early.** A required UUID and bounded
   strings fail inside the SDK with a clear message. `id?: string` accepts
   anything, so mistakes surface deep in the handler as confusing behaviour.
4. **One job per tool keeps side effects honest.** Because `note` both reads and
   writes, the host cannot auto-approve the safe call or confirm the dangerous
   one; `get_note` can be marked read-only and `delete_note` destructive.
5. **Its errors are recoverable.** `ERR_404` is a dead end. "No note with id X.
   Use `list_notes` to see the notes that exist" gives the model a next step, so
   a bad call turns into a corrected one instead of a failed conversation.

In short: the bad tool is a function the model has to guess at; the good tool is
a contract it can follow.

## Reflection

_These three lines are a draft: rewrite them in your own words before you submit._

- **What I learned:** a tool's name, description and schema are the interface the
  model actually uses, and keeping notes in KV instead of Worker memory is what
  makes them survive and stay visible on every copy of the server.
- **What was hard and how I got past it:** at first I couldn't tell whether the
  server was working, because opening `/mcp` in the browser showed nothing and
  the Inspector kept saying "Not found"; I got past it by watching the server log,
  which showed the Inspector was calling `/mcp.` with a stray period (and that a
  browser only sends GET), and then testing the exact URL in the MCP Inspector and
  the chat apps.
- **What I will learn next on my own:** how to add sign-in and real data to the
  server, starting with auth in step 4 and Postgres in step 5.
