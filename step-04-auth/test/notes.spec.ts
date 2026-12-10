import { beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/index";
import type { Tenant } from "../src/tenant";
import { migrate, seedCompany } from "./auth-db";
import { connectInMemory } from "./mcp-client";

type ToolResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type InMemoryClient = Awaited<ReturnType<typeof connectInMemory>>;

beforeAll(async () => {
  await migrate();
  await seedCompany("org-a", "user-a", "member");
  await seedCompany("org-a", "user-b", "member");
  await seedCompany("org-a", "user-admin", "admin");
  await seedCompany("org-b", "user-c", "member");
});

const tenantA: Tenant = { userId: "user-a", orgId: "org-a", role: "member" };
const tenantB: Tenant = { userId: "user-b", orgId: "org-a", role: "member" };
const admin: Tenant = { userId: "user-admin", orgId: "org-a", role: "admin" };

async function clientFor(tenant: Tenant): Promise<InMemoryClient> {
  return connectInMemory(createServer({ resourcesChanged: () => {} }, tenant));
}

async function callTool(
  client: InMemoryClient,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const reply = await client.rpc("tools/call", { name, arguments: args });
  return (reply.result ?? {}) as ToolResult;
}

describe("notes tools", () => {
  it("creates, reads, lists and deletes a note", async () => {
    const client = await clientFor(tenantA);
    const created = await callTool(client, "create_note", {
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

    const got = await callTool(client, "get_note", { id });
    expect(got.structuredContent?.title).toBe("Call Karachi Foods");
    expect(got.structuredContent?.body).toContain("price list");
    expect(got.content?.[0]?.text).toContain("Call Karachi Foods");

    const listed = await callTool(client, "list_notes", { limit: 50 });
    const summaries = (listed.structuredContent?.notes ?? []) as Array<{
      id: string;
    }>;
    expect(summaries.map((note) => note.id)).toContain(id);
    // The summary is short: no full body.
    expect(summaries.find((note) => note.id === id)).not.toHaveProperty("body");

    const deleted = await callTool(client, "delete_note", { id });
    expect(deleted.structuredContent?.deleted).toBe(true);
    expect(deleted.content?.[0]?.text).toContain(id);

    const gone = await callTool(client, "get_note", { id });
    expect(gone.isError).toBe(true);
    await client.close();
  });

  it("advertises annotations a host can act on", async () => {
    const client = await clientFor(tenantA);
    const reply = await client.rpc("tools/list");
    const tools = (reply.result?.tools ?? []) as Array<{
      name: string;
      annotations?: Record<string, unknown>;
    }>;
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
    await client.close();
  });

  it("returns a recoverable error for an unknown id", async () => {
    const client = await clientFor(tenantA);
    const missing = await callTool(client, "get_note", {
      id: crypto.randomUUID(),
    });
    expect(missing.isError).toBe(true);
    expect(missing.content?.[0]?.text).toContain("list_notes");
    await client.close();
  });

  it("turns invalid input into a recoverable tool error", async () => {
    const client = await clientFor(tenantA);
    const badId = await callTool(client, "get_note", { id: "not-a-uuid" });
    expect(badId.isError).toBe(true);
    expect(badId.content?.[0]?.text).toContain("Invalid UUID");

    const empty = await callTool(client, "create_note", {
      title: "",
      body: "",
    });
    expect(empty.isError).toBe(true);
    expect(empty.content?.[0]?.text).toContain("title");
    await client.close();
  });

  it("keeps every note when 20 creates run at once", async () => {
    const client = await clientFor(tenantA);
    const created = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        callTool(client, "create_note", {
          title: `Concurrent note ${i + 1}`,
          body: "Written at the same time as the others.",
        }),
      ),
    );
    const ids = created.map((result) => result.structuredContent?.id);
    expect(new Set(ids).size).toBe(20);

    const listed = await callTool(client, "list_notes", { limit: 50 });
    const listedIds = new Set(
      ((listed.structuredContent?.notes ?? []) as Array<{ id: string }>).map(
        (note) => note.id,
      ),
    );
    for (const id of ids) {
      expect(listedIds.has(id as string)).toBe(true);
    }
    await client.close();
  });

  it("never shows one user another user's note", async () => {
    const clientA = await clientFor(tenantA);
    const created = await callTool(clientA, "create_note", {
      title: "Private to A",
      body: "B must not see this.",
    });
    const id = created.structuredContent?.id as string;

    // Same company, different user: the key prefix is different.
    const clientB = await clientFor(tenantB);
    const got = await callTool(clientB, "get_note", { id });
    expect(got.isError).toBe(true);
    expect(got.content?.[0]?.text).toContain("list_notes");

    const read = await clientB.rpc("resources/read", { uri: `note://${id}` });
    expect(read.error?.message).toContain("Resource not found");

    const listed = await callTool(clientB, "list_notes", { limit: 50 });
    const ids = ((listed.structuredContent?.notes ?? []) as Array<{
      id: string;
    }>).map((note) => note.id);
    expect(ids).not.toContain(id);

    await clientA.close();
    await clientB.close();
  });

  it("lists notes as resources and reads their text over MCP", async () => {
    const client = await clientFor(tenantA);
    const created = await callTool(client, "create_note", {
      title: "Attach this note",
      body: "Karachi Foods needs a quote.",
      tags: ["pricing"],
    });
    const id = created.structuredContent?.id as string;
    const uri = `note://${id}`;

    const templates = await client.rpc("resources/templates/list");
    expect(
      (templates.result?.resourceTemplates as Array<{ uriTemplate: string }>).map(
        (t) => t.uriTemplate,
      ),
    ).toContain("note://{id}");

    const listed = await client.rpc("resources/list");
    const resource = (
      listed.result?.resources as Array<{
        uri: string;
        name: string;
        mimeType?: string;
        annotations?: Record<string, unknown>;
      }>
    ).find((r) => r.uri === uri);
    expect(resource?.name).toBe("Attach this note");
    expect(resource?.mimeType).toBe("text/plain");
    expect(resource?.annotations?.lastModified).toEqual(expect.any(String));

    const read = await client.rpc("resources/read", { uri });
    const contents = read.result?.contents as Array<{ uri: string; text?: string }>;
    expect(contents[0]?.uri).toBe(uri);
    expect(contents[0]?.text).toContain("Karachi Foods needs a quote.");

    const missing = await client.rpc("resources/read", {
      uri: `note://${crypto.randomUUID()}`,
    });
    expect(missing.error?.code).toBe(-32602);
    expect(missing.error?.message).toContain("Resource not found");

    await callTool(client, "delete_note", { id });
    await client.close();
  });

  it("offers summarize_notes with an optional tag argument", async () => {
    const client = await clientFor(tenantA);
    const listed = await client.rpc("prompts/list");
    const prompt = (
      listed.result?.prompts as Array<{
        name: string;
        arguments?: Array<{ name: string }>;
      }>
    ).find((p) => p.name === "summarize_notes");
    expect(prompt?.arguments?.map((a) => a.name)).toContain("tag");

    const plain = await client.rpc("prompts/get", {
      name: "summarize_notes",
      arguments: {},
    });
    const plainMessages = plain.result?.messages as Array<{
      role: string;
      content: { text?: string };
    }>;
    expect(plainMessages[0]?.role).toBe("user");
    expect(plainMessages[0]?.content.text).toContain("list_notes");

    const tagged = await client.rpc("prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "pricing" },
    });
    const taggedMessages = tagged.result?.messages as Array<{
      content: { text?: string };
    }>;
    expect(taggedMessages[0]?.content.text).toContain('tagged "pricing"');
    await client.close();
  });
});

describe("list_company_members", () => {
  it("lets an admin list the company's members", async () => {
    const client = await clientFor(admin);
    const result = await callTool(client, "list_company_members", {});
    expect(result.isError).not.toBe(true);
    const members = result.structuredContent?.members as Array<{ id: string }>;
    expect(members.map((m) => m.id).sort()).toEqual([
      "user-a",
      "user-admin",
      "user-b",
    ]);
    await client.close();
  });

  it("refuses a member, even though the tool is listed", async () => {
    const client = await clientFor(tenantA);
    const result = await callTool(client, "list_company_members", {});
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain("admin");
    await client.close();
  });
});
