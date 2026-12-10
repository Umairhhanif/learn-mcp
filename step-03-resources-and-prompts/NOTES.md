Live /mcp URL: https://learn-mcp-step-03.umairhhanif0.workers.dev/mcp

## Why MCP prompts are rarely used today

`summarize_notes` is a prompt: a named template with an optional `tag` argument. `prompts/get` returns messages that tell the model to call `list_notes` to find ids, `get_note` to read the full text, and any `note://` resources the user attached. The prompt does not summarize anything itself — the model writes the summary in the chat.

Prompts are still part of the 2026-07-28 spec and are not deprecated, but few servers ship them:

- They are **user-controlled**. Someone has to find the slash command or menu item, remember it exists, and fill in its arguments. The model cannot decide to use one halfway through answering a question, which is when a procedure is usually needed.
- Hosts expose prompts in different ways, and some clients do not surface them at all. A feature the user cannot find might as well not exist, so a portable server keeps a tool route to the same data — which this server does.
- A prompt is always the same canned text. It loads into the conversation only when the user picks it, cannot be paged or read in pieces, and has no integrity check or version information. Every user has to rediscover it.
- Skills (step 10) now do the same job better: they carry a reusable procedure to every client that connects, without asking the user to open a menu.

## How a skill served over MCP differs (step 10)

A skill is a folder with a `SKILL.md` (name, description, instructions) and optional reference files, served with the `io.modelcontextprotocol/skills` extension. The server offers `skills/list` and `skills/get`; the files themselves are read with ordinary `resources/read` at addresses such as `skill://invoice-triage/SKILL.md`. Each entry carries a manifest with file sizes and SHA-256 fingerprints.

| | `summarize_notes` prompt (this step) | Skill over MCP (step 10) |
| --- | --- | --- |
| **Who picks it** | The user, from a slash command or menu, and supplies the arguments | The model reads the skill descriptions from `skills/list` and picks the one that fits the task; the app may ask the user first |
| **When it loads** | `prompts/get` returns all its messages at the moment the user picks it | The app reads only `SKILL.md`, then any named reference file, with `resources/read` when the model needs them — progressive disclosure keeps context small |
| **What the app checks** | Nothing beyond the prompt name and arguments | File size and fingerprint against the manifest, and the client's own approval before loading; content that fails the check is not used |
| **Updates and clients** | Each client stores the canned text; the user has to find it again | The server changes the files and every client reads the current version on demand; a skill can be tailored per company and marked `private` where needed. Clients without the Skills extension still get the ordinary tools and resources |

Why this works better across clients: it does not depend on a client having a good prompt menu. The model selects the procedure from its description, the app loads only what is needed, and the manifest plus approval rules give the app a way to trust what it loaded. Skills over MCP are a Beta extension — public beta in Claude and partial support in ChatGPT at the time of writing — so the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) is the source of truth; the plain tools in this server remain the fallback everywhere.

## Tool, resource or prompt? A review of the whole server

I read every registration in `src/index.ts`. The server offers four tools, one resource template and one prompt. The choice in each case is about **who decides to use the feature**, not about who wrote it.

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model decides to browse mid-answer and chooses `limit`, `cursor` and `sort`. It returns short summaries, not bodies, and is marked `readOnlyHint`. A resource cannot take model-chosen parameters at the moment of use; the app or user attaches it. |
| `get_note` | Tool | The model picks an id and asks for the full note. It is model-controlled and returns a recoverable error for a missing id. It overlaps with `resources/read`, but stays as a tool so clients that do not show resources can still read notes. |
| `create_note` | Tool | It writes to KV and returns the new id. Resources must be read-only and prompts must have no side effects, so a write can only be a tool. Annotations say it is not read-only and not destructive. |
| `delete_note` | Tool | A destructive, irreversible write, marked `destructiveHint: true`. It must stay a tool so the host can ask for confirmation. |
| `note://{id}` (`resources/list`, `resources/templates/list`, `resources/read`) | Resource + resource template | A note has a stable address and is read-only data the app or user chooses to attach. Reading it changes nothing, returns the note text as `text/plain`, and raises a protocol error for an unknown id rather than empty content. `lastModified` tells the host when the note changed. |
| `summarize_notes` | Prompt | A ready-made message template with an optional `tag` that a **user** picks. `prompts/get` builds messages; it does not read or write data and does not write the summary. It is a procedure, not data (so not a resource), and it is not a model-chosen action (so not a tool). |
| `notifications/resources/list_changed` | Not a primitive | A protocol mechanism sent through `handler.notify` after `create_note` and `delete_note`. It belongs with the write tools, not alongside the MCP surface as a separate feature. |
| `capabilities`, `instructions`, the KV helpers and the module-level handler | Not features | They are metadata and wiring: they describe the surface, read KV and deliver notifications. Nothing in them is chosen by a client as a tool, resource or prompt. |

**What I would move, and when:**

- `summarize_notes` should become a **skill served over MCP in step 10**. A skill is picked by the model from its description, loaded only when needed with `resources/read`, and works the same way in clients that do not surface prompt menus. Keep the prompt here as the teaching example and the simple fallback.
- `get_note` and `list_notes` are candidates to become **resource-only** once every client reliably lets users attach and browse resources. Today several clients do not, so removing the tools would break portability; keep both routes to the same KV data and revisit after the cross-client testing in step 18.
- `resources/read` must gain an **ownership check** once sign-in arrives in step 4 and tenant isolation in step 7. A URI is an address, not a permission — a foreign id should look the same as a missing note. The list/read results that depend on the caller should be marked `cacheScope: "private"` so a shared cache cannot hand one user's notes to another.
- `resources/list` currently walks every KV page. If a company has thousands of notes, add pagination and a short `ttlMs` cache hint; the template already covers notes that are not listed, which is exactly what templates are for.
- `delete_note` stays a tool but needs an explicit confirmation through elicitation in step 16; its annotation only hints to the host, it does not enforce anything.
- Any future **search by keyword** belongs in a tool, not a `note://search/{word}` template: the model must choose the search term mid-answer. Search by meaning (step 8) will be a tool for the same reason.

## References

- [MCP: Prompts](https://modelcontextprotocol.io/specification/2026-07-28/server/prompts)
- [MCP: Resources](https://modelcontextprotocol.io/specification/2026-07-28/server/resources)
- [MCP: Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)
- [Book 20.11: How does a skill travel with the connector?](https://agentfactory.panaversity.org/building-ai-workers/mcp-apps/skills-that-travel-with-the-server/)
- [Skills extension overview](https://modelcontextprotocol.io/extensions/skills/overview)
- [Step 10: Skills over MCP](../step-10-skills-over-mcp/)

## Practice questions

Tried To Attempt the Question Some were guess but some were right.

`Practice: 1 D, 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B, 11 C, 12 B, 13 A, 14 D, 15 A`

## Submission checklist status

As of 10 Dec 2026 (tick the rest off as you finish them in GitHub Desktop):

- [x] All code for this step is in `step-03-resources-and-prompts/`
- [x] No secrets are committed (no `.dev.vars`; `.gitignore` covers it)
- [x] The server is deployed and the `/mcp` URL works: `https://learn-mcp-step-03.umairhhanif0.workers.dev/mcp`
- [x] `NOTES.md` starts with this step's live `/mcp` URL
- [x] Screenshots are in this folder as `claude.png` and `chatgpt.png`
- [x] Reflection is at the end of this file
- [X] It works in claude.ai or Claude Desktop (manual test)
- [X] It works in ChatGPT, or this file records how ChatGPT shows resources and prompts today
- [X] My fork is synced with the bootcamp repo
- [X] Code is committed and pushed to my fork
- [X] Tagged `step-03-done` and pushed
- [X] Submitted through the form (fork URL, last step completed, live server URL)

## Reflection

- **What I learned:** the three MCP primitives and who controls each one. The model picks tools, the app or user picks resources, and the user picks prompts. I also learned how to serve each note as a resource with a `note://{id}` template, how to list and read them, and how to send a list-changed notification when a note is created or deleted.
- **What was hard, and how I got past it:** the notification part. It was not clear at first why the message only reaches clients that keep a `subscriptions/listen` stream open on the same handler. I got past it by reading the MCP subscriptions docs and by testing it with two curl commands: one that holds the stream open, and one that creates a note while it is open.
- **What I will learn next on my own:** how to add sign-in and real multi-tenant data, starting with Better Auth in step 4, and later how skills served over MCP (step 10) take over the job prompts do today.
