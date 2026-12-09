import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

// Notes live in Workers KV, never in this Worker's memory. Cloudflare runs many
// copies of a Worker and replaces them at any time, so a note kept in a
// module-level variable would vanish with its copy and be invisible to the
// others. KV is shared by every copy and survives restarts.
const NOTE_PREFIX = "note:";
const noteKey = (id: string) => `${NOTE_PREFIX}${id}`;

const NoteSchema = z.object({
  id: z.uuid().describe("The note's unique id"),
  title: z.string().describe("Short title of the note"),
  body: z.string().describe("The note's full text"),
  tags: z.array(z.string()).describe("Labels attached to the note"),
  createdAt: z.iso.datetime().describe("When the note was created (ISO 8601)"),
  updatedAt: z.iso.datetime().describe("When the note last changed (ISO 8601)"),
});

type Note = z.infer<typeof NoteSchema>;

const NoteSummarySchema = NoteSchema.pick({
  id: true,
  title: true,
  tags: true,
  createdAt: true,
  updatedAt: true,
});

// Read one note from KV. A missing key, or a value that is not a valid note,
// both mean "no such note" to the tools. KV failures still throw, and the
// tools turn those into recoverable results.
async function readNote(id: string): Promise<Note | null> {
  const raw = await env.NOTES.get(noteKey(id));
  if (raw === null) return null;
  try {
    const parsed = NoteSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

// A tool error the model can act on: it says what failed and what to try next,
// and it is returned as a result instead of thrown out of the tool.
function toolError(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true as const };
}

// Build a fresh server for every request. The handler calls this factory
// per request, so nothing about a request is ever kept in module scope.
function createServer() {
  const server = new McpServer(
    { name: "learn-mcp-step-02", version: "0.1.0" },
    {
      instructions:
        "Stockroom stores notes for customers' sales reps. Use list_notes to browse notes and find an id, get_note to read one note in full, create_note to save a new note, and delete_note to remove one. The id-taking tools expect an id returned by list_notes or create_note.",
    },
  );

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List notes as short summaries (id, title, tags and dates, but not the full text). Use this to browse what exists or to find a note's id before get_note or delete_note. Returns at most `limit` notes; pass the returned `nextCursor` as `cursor` to see the next page.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("How many notes to return per page (1-50). Defaults to 20."),
        cursor: z
          .string()
          .optional()
          .describe(
            "The nextCursor from a previous list_notes call. Omit for the first page.",
          ),
        sort: z
          .enum(["newest", "oldest"])
          .default("newest")
          .describe(
            "Order of the notes on the page: newest first (default) or oldest first.",
          ),
      }),
      outputSchema: z.object({
        notes: z.array(NoteSummarySchema),
        nextCursor: z
          .string()
          .optional()
          .describe("Pass this as cursor to fetch the next page"),
      }),
      annotations: { title: "List notes", readOnlyHint: true },
    },
    async ({ limit, cursor, sort }) => {
      try {
        const listed = await env.NOTES.list({
          prefix: NOTE_PREFIX,
          limit,
          cursor,
        });

        const pages = await Promise.all(
          listed.keys.map((key) => readNote(key.name.slice(NOTE_PREFIX.length))),
        );
        // KV lists keys in lexicographic order, not by date, so sort the page here.
        const notes = pages
          .filter((note): note is Note => note !== null)
          .sort((a, b) =>
            sort === "oldest"
              ? a.createdAt.localeCompare(b.createdAt)
              : b.createdAt.localeCompare(a.createdAt),
          )
          .map(({ id, title, tags, createdAt, updatedAt }) => ({
            id,
            title,
            tags,
            createdAt,
            updatedAt,
          }));

        const nextCursor = listed.list_complete ? undefined : listed.cursor;
        return {
          content: [
            {
              type: "text",
              text: `Found ${notes.length} note${notes.length === 1 ? "" : "s"}${nextCursor ? " (more available; pass nextCursor as cursor)" : ""}.`,
            },
          ],
          structuredContent: { notes, nextCursor },
        };
      } catch (error) {
        return toolError(
          `Could not list notes (${messageOf(error)}). If you passed a cursor, omit it to start again from the first page.`,
        );
      }
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description:
        "Read one note in full by its id, including the body. Use this when the user asks to see, read or open a specific note. This does not search by title: if you don't know the id, call list_notes first.",
      inputSchema: z.object({
        id: z
          .uuid()
          .describe("The note id, as returned by list_notes or create_note"),
      }),
      outputSchema: NoteSchema,
      annotations: { title: "Get note", readOnlyHint: true },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await readNote(id);
      } catch (error) {
        return toolError(
          `Could not read note ${id} from storage (${messageOf(error)}). Try again, or call list_notes to see what is available.`,
        );
      }
      if (note === null) {
        return toolError(
          `No note with id ${id}. Use list_notes to see the notes that exist, then pass one of their ids.`,
        );
      }
      return {
        content: [{ type: "text", text: `${note.title}\n\n${note.body}` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description:
        "Save a new note with a title, a body and optional tags. Use this when the user wants to add, write down or remember something. Returns the new note's id, which get_note and delete_note need.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe("A short title (1-120 characters)"),
        body: z
          .string()
          .min(1)
          .max(10_000)
          .describe("The full text of the note (1-10,000 characters)"),
        tags: z
          .array(z.string().trim().min(1).max(32))
          .max(10)
          .default([])
          .describe(
            "Up to 10 short labels, such as a customer or product name",
          ),
      }),
      outputSchema: z.object({
        id: z.uuid().describe("The new note's id"),
        title: z.string().describe("The title that was saved"),
        createdAt: z.iso.datetime().describe("When the note was created"),
      }),
      annotations: {
        title: "Create note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ title, body, tags }) => {
      const now = new Date().toISOString();
      const note: Note = {
        id: crypto.randomUUID(),
        title,
        body,
        tags,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await env.NOTES.put(noteKey(note.id), JSON.stringify(note));
      } catch (error) {
        return toolError(
          `Could not save the note (${messageOf(error)}). Nothing was saved; try again.`,
        );
      }
      return {
        content: [
          {
            type: "text",
            text: `Created note "${note.title}" with id ${note.id}.`,
          },
        ],
        structuredContent: {
          id: note.id,
          title: note.title,
          createdAt: note.createdAt,
        },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description:
        "Permanently delete one note by id. Use this only when the user clearly asks to remove a note; the text cannot be recovered afterwards. If you don't know the id, call list_notes first.",
      inputSchema: z.object({
        id: z.uuid().describe("The id of the note to delete"),
      }),
      outputSchema: z.object({
        id: z.uuid().describe("The id of the deleted note"),
        title: z.string().describe("The title of the deleted note"),
        deleted: z.literal(true).describe("True once the note is gone"),
      }),
      annotations: {
        title: "Delete note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await readNote(id);
      } catch (error) {
        return toolError(
          `Could not read note ${id} (${messageOf(error)}). Nothing was deleted; try again.`,
        );
      }
      if (note === null) {
        return toolError(
          `No note with id ${id}, so nothing was deleted. Use list_notes to find the right id.`,
        );
      }
      try {
        await env.NOTES.delete(noteKey(id));
      } catch (error) {
        return toolError(
          `Could not delete note ${id} (${messageOf(error)}). It may still exist; try again.`,
        );
      }
      return {
        content: [
          { type: "text", text: `Deleted note "${note.title}" (${id}).` },
        ],
        structuredContent: { id, title: note.title, deleted: true as const },
      };
    },
  );

  return server;
}

// Create the handler once at module level. It holds only the stateless
// factory above; each request gets its own new McpServer from the factory.
const handler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return handler(request, env, ctx);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
