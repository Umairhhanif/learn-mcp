import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type ToolResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type ToolInfo = {
  name: string;
  annotations?: Record<string, unknown>;
};

type JsonRpcMessage = {
  id?: number;
  result?: ToolResult & { tools?: ToolInfo[] };
  error?: { message?: string };
};

// The handler answers POSTs with an SSE stream, so pull the JSON out of the
// `data:` lines before checking it.
function parseSseMessages(body: string): JsonRpcMessage[] {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice("data: ".length)) as JsonRpcMessage);
}

let nextId = 1;

// Send one JSON-RPC request through the Worker, exactly as a client would.
async function rpc(
  method: string,
  params?: Record<string, unknown>,
): Promise<JsonRpcMessage> {
  const id = nextId++;
  const response = await exports.default.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params ? { params } : {}),
    }),
  });

  if (response.status !== 200) {
    throw new Error(`Unexpected ${response.status}: ${await response.text()}`);
  }

  const messages = parseSseMessages(await response.text());
  const message = messages.find((m) => m.id === id) ?? messages[0];
  if (message?.error) {
    throw new Error(message.error.message ?? "JSON-RPC error");
  }
  return message ?? {};
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const message = await rpc("tools/call", { name, arguments: args });
  return message.result ?? {};
}

describe("notes tools", () => {
  it("creates, reads, lists and deletes a note", async () => {
    const created = await callTool("create_note", {
      title: "Call Karachi Foods",
      body: "Wants a price list on Friday.",
      tags: ["customer"],
    });
    expect(created.isError).not.toBe(true);
    const id = created.structuredContent?.id as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    // Every tool returns a text summary next to the structured content.
    expect(created.content?.[0]?.type).toBe("text");
    expect(created.content?.[0]?.text).toContain(id);

    const got = await callTool("get_note", { id });
    expect(got.structuredContent?.title).toBe("Call Karachi Foods");
    expect(got.structuredContent?.body).toContain("price list");
    expect(got.content?.[0]?.text).toContain("Call Karachi Foods");

    const listed = await callTool("list_notes", { limit: 50 });
    const summaries = (listed.structuredContent?.notes ?? []) as Array<{
      id: string;
    }>;
    expect(summaries.map((note) => note.id)).toContain(id);
    // The summary is short: no full body.
    expect(summaries.find((note) => note.id === id)).not.toHaveProperty("body");

    const deleted = await callTool("delete_note", { id });
    expect(deleted.structuredContent?.deleted).toBe(true);
    expect(deleted.content?.[0]?.text).toContain(id);

    const gone = await callTool("get_note", { id });
    expect(gone.isError).toBe(true);
  });

  it("advertises annotations a host can act on", async () => {
    const message = await rpc("tools/list");
    const tools = message.result?.tools ?? [];
    const annotations = Object.fromEntries(
      tools.map((tool) => [tool.name, tool.annotations ?? {}]),
    );

    // Read tools can be auto-approved.
    expect(annotations.list_notes.readOnlyHint).toBe(true);
    expect(annotations.get_note.readOnlyHint).toBe(true);
    // delete_note can be confirmed; create_note writes but destroys nothing.
    expect(annotations.delete_note.destructiveHint).toBe(true);
    expect(annotations.delete_note.readOnlyHint).toBe(false);
    expect(annotations.create_note.destructiveHint).toBe(false);
    expect(annotations.create_note.readOnlyHint).toBe(false);
  });

  it("returns a recoverable error for an unknown id", async () => {
    const missing = await callTool("get_note", { id: crypto.randomUUID() });
    expect(missing.isError).toBe(true);
    expect(missing.content?.[0]?.text).toContain("list_notes");
  });

  it("turns invalid input into a recoverable tool error", async () => {
    const badId = await callTool("get_note", { id: "not-a-uuid" });
    expect(badId.isError).toBe(true);
    expect(badId.content?.[0]?.text).toContain("Invalid UUID");

    const empty = await callTool("create_note", { title: "", body: "" });
    expect(empty.isError).toBe(true);
    expect(empty.content?.[0]?.text).toContain("title");
  });

  it("keeps every note when 20 creates run at once", async () => {
    const created = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        callTool("create_note", {
          title: `Concurrent note ${i + 1}`,
          body: "Written at the same time as the others.",
        }),
      ),
    );
    const ids = created.map((result) => result.structuredContent?.id);
    expect(new Set(ids).size).toBe(20);

    const listed = await callTool("list_notes", { limit: 50 });
    const listedIds = new Set(
      ((listed.structuredContent?.notes ?? []) as Array<{ id: string }>).map(
        (note) => note.id,
      ),
    );
    for (const id of ids) {
      expect(listedIds.has(id as string)).toBe(true);
    }
  });
});
