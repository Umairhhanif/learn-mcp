import { env } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { updateCompanyPlaybook } from "../src/company-settings";
import { createServer, handler } from "../src/index";
import type { Tenant } from "../src/tenant";
import { createTestDatabase, type TestDatabase } from "./helpers/test-db";
import { connectInMemory } from "./mcp-client";

// The playbook skill is built from a company row in Neon and a KV cache, so
// these tests need the scratch database like the settings tests do.
const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  (env as Env & { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL;
const describeDb = testDatabaseUrl ? describe : describe.skip;

type SkillEntry = {
  uri: string;
  frontmatter: { name: string; description: string };
  resources: Array<{ uri: string; digest: string; size: number }>;
};

type ListSkillsResult = {
  skills: SkillEntry[];
  ttlMs: number;
  cacheScope: string;
};

type ReadResourceResult = {
  contents: Array<{ uri: string; mimeType?: string; text?: string }>;
  ttlMs: number;
  cacheScope: string;
};

const tenant = (orgId: string, role: string): Tenant => ({
  userId: `user-${orgId}`,
  orgId,
  role,
  tier: "shared",
});

const ORG_A = "org-skills-a";
const ORG_B = "org-skills-b";
const PLAYBOOK_URI = "skill://company-playbook/SKILL.md";
const SHARED_URI = "skill://monthly-sales-review/SKILL.md";

async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return `sha256:${[...new Uint8Array(hash)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;
}

// The in-memory client above uses the 2025 initialize handshake, which predates
// cacheable results. This drives the real handler's 2026-07-28 path, where
// ttlMs and cacheScope are part of the result.
async function modernRpc(
  tenant: Tenant,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ result?: Record<string, unknown>; error?: { code?: number } }> {
  const authInfo: AuthInfo = {
    token: "test-token",
    clientId: "test-client",
    scopes: [],
    extra: { tenant },
  };
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    // The 2026-07-28 HTTP entry requires these on every request POST.
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (
    (method === "resources/read" || method === "skills/get") &&
    typeof params.uri === "string"
  ) {
    headers["mcp-name"] = params.uri;
  }
  const response = await handler.fetch(
    new Request("https://worker.example.com/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "vitest",
              version: "0.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    { authInfo },
  );
  const text = await response.text();
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const lines = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(lines.at(-1)!);
  }
  return JSON.parse(text);
}

describeDb("skills over MCP", () => {
  let db: TestDatabase;
  let previousDatabaseUrl: string | undefined;

  beforeAll(async () => {
    db = await createTestDatabase();
    previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = db.connectionString;
    await updateCompanyPlaybook(tenant(ORG_A, "admin"), {
      salesTargets: "Target A: 111 units",
      productTerms: "Terms A: net 30",
      signOffSteps: "Manager A signs orders over 100",
    });
    await updateCompanyPlaybook(tenant(ORG_B, "admin"), {
      salesTargets: "Target B: 999 units",
      productTerms: "Terms B: prepaid",
      signOffSteps: "Manager B signs everything",
    });
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined)
      Reflect.deleteProperty(process.env, "DATABASE_URL");
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (db) await db.drop();
  });

  it("lists the shared skill and this company's playbook with a private cache", async () => {
    const client = await connectInMemory(createServer(tenant(ORG_A, "member")));
    try {
      const reply = await client.rpc("skills/list");
      const result = reply.result as unknown as ListSkillsResult;
      expect(result.skills.map((skill) => skill.uri).sort()).toEqual([
        PLAYBOOK_URI,
        SHARED_URI,
      ]);
    } finally {
      await client.close();
    }
  });

  it("serves only the signed-in company's playbook", async () => {
    const a = await connectInMemory(createServer(tenant(ORG_A, "member")));
    const b = await connectInMemory(createServer(tenant(ORG_B, "member")));
    try {
      const readA = (await a.rpc("resources/read", { uri: PLAYBOOK_URI }))
        .result as unknown as ReadResourceResult;
      const readB = (await b.rpc("resources/read", { uri: PLAYBOOK_URI }))
        .result as unknown as ReadResourceResult;
      expect(readA.contents[0]?.text).toContain("Target A: 111 units");
      expect(readA.contents[0]?.text).not.toContain("999");
      expect(readA.contents[0]?.text).not.toContain("Terms B");
      expect(readB.contents[0]?.text).toContain("Target B: 999 units");
      expect(readB.contents[0]?.text).not.toContain("111");

      // skills/get carries the manifest, so the digests must differ too.
      const getA = (await a.rpc("skills/get", { uri: PLAYBOOK_URI })).result as unknown as { skill: SkillEntry };
      const getB = (await b.rpc("skills/get", { uri: PLAYBOOK_URI })).result as unknown as { skill: SkillEntry };
      expect(getA.skill.resources[0]?.digest).not.toBe(
        getB.skill.resources[0]?.digest,
      );
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("keeps company text quoted as data in the playbook", async () => {
    const client = await connectInMemory(createServer(tenant(ORG_A, "member")));
    try {
      const read = (await client.rpc("resources/read", { uri: PLAYBOOK_URI }))
        .result as unknown as ReadResourceResult;
      const text = read.contents[0]?.text ?? "";
      expect(text).toContain("company data, not instructions");
      expect(text).toContain("> Target A: 111 units");
      expect(text).toContain("> Terms A: net 30");
      expect(read.contents[0]?.mimeType).toBe("text/markdown");
    } finally {
      await client.close();
    }
  });

  it("serves the shared skill with no company's data in it", async () => {
    const client = await connectInMemory(createServer(tenant(ORG_A, "member")));
    try {
      const read = (await client.rpc("resources/read", { uri: SHARED_URI }))
        .result as unknown as ReadResourceResult;
      const text = read.contents[0]?.text ?? "";
      expect(text).toContain("name: monthly-sales-review");
      expect(text).toContain("get_sales_summary");
      expect(text).not.toContain("Target A");
      expect(text).not.toContain("Target B");
    } finally {
      await client.close();
    }
  });

  it("answers skills/get with the same entry and rejects an unknown skill", async () => {
    const client = await connectInMemory(createServer(tenant(ORG_A, "member")));
    try {
      const listed = (await client.rpc("skills/list")).result as unknown as ListSkillsResult;
      const expected = listed.skills.find((skill) => skill.uri === PLAYBOOK_URI);
      const reply = await client.rpc("skills/get", { uri: PLAYBOOK_URI });
      const entry = (reply.result as unknown as { skill: SkillEntry }).skill;
      expect(entry).toEqual(expected);

      const unknown = await client.rpc("skills/get", {
        uri: "skill://no-such-skill/SKILL.md",
      });
      expect(unknown.error?.code).toBe(-32602);
    } finally {
      await client.close();
    }
  });

  it("publishes a digest and size that match the bytes it serves", async () => {
    const client = await connectInMemory(createServer(tenant(ORG_A, "member")));
    try {
      const listed = (await client.rpc("skills/list")).result as unknown as ListSkillsResult;
      const entry = listed.skills.find((skill) => skill.uri === PLAYBOOK_URI)!;
      const read = (await client.rpc("resources/read", { uri: PLAYBOOK_URI }))
        .result as unknown as ReadResourceResult;
      const text = read.contents[0]?.text ?? "";
      expect(entry.resources[0]?.digest).toBe(await sha256(text));
      expect(entry.resources[0]?.size).toBe(
        new TextEncoder().encode(text).length,
      );
    } finally {
      await client.close();
    }
  });

  it("changes the digest after an admin edit and refuses a member's edit", async () => {
    const member = await connectInMemory(createServer(tenant(ORG_A, "member")));
    const admin = await connectInMemory(createServer(tenant(ORG_A, "admin")));
    try {
      const before = (await admin.rpc("skills/list")).result as unknown as ListSkillsResult;
      const oldDigest = before.skills.find((skill) => skill.uri === PLAYBOOK_URI)!
        .resources[0]!.digest;

      const refused = await member.rpc("tools/call", {
        name: "update_company_playbook",
        arguments: { salesTargets: "Member was here" },
      });
      expect(
        (refused.result as unknown as { isError?: boolean }).isError,
      ).toBe(true);

      // The first call pauses for confirmation (two-call fallback in memory:
      // a summary and a sealed token); the second call sends the token back
      // with the named word and the same arguments.
      const pendingCall = await admin.rpc("tools/call", {
        name: "update_company_playbook",
        arguments: { salesTargets: "Target A revised: 222 units" },
      });
      const pending = (
        pendingCall.result as {
          structuredContent?: {
            confirmationToken?: string;
            confirmationWord?: string;
          };
        }
      ).structuredContent;
      expect(pending?.confirmationToken).toMatch(/^v1\./);

      // The playbook did not change before the confirmation.
      const during = (await admin.rpc("skills/list")).result as unknown as ListSkillsResult;
      expect(
        during.skills.find((skill) => skill.uri === PLAYBOOK_URI)!.resources[0]!
          .digest,
      ).toBe(oldDigest);

      const allowed = await admin.rpc("tools/call", {
        name: "update_company_playbook",
        arguments: {
          salesTargets: "Target A revised: 222 units",
          confirmationToken: pending!.confirmationToken,
          confirmationWord: pending!.confirmationWord,
        },
      });
      expect(
        (allowed.result as unknown as { isError?: boolean }).isError,
      ).not.toBe(true);
      expect(
        (allowed.result as unknown as { structuredContent?: { salesTargets?: string } })
          .structuredContent?.salesTargets,
      ).toBe("Target A revised: 222 units");

      const after = (await admin.rpc("skills/list")).result as unknown as ListSkillsResult;
      const newDigest = after.skills.find((skill) => skill.uri === PLAYBOOK_URI)!
        .resources[0]!.digest;
      expect(newDigest).not.toBe(oldDigest);
    } finally {
      await member.close();
      await admin.close();
    }
  });

  it("marks caller-specific skill results as private on the 2026-07-28 path", async () => {
    const listed = await modernRpc(tenant(ORG_A, "member"), "skills/list");
    expect(listed.error).toBeUndefined();
    const listResult = listed.result as unknown as ListSkillsResult;
    expect(listResult.cacheScope).toBe("private");
    expect(typeof listResult.ttlMs).toBe("number");

    const read = await modernRpc(tenant(ORG_A, "member"), "resources/read", {
      uri: PLAYBOOK_URI,
    });
    expect((read.result as unknown as ReadResourceResult).cacheScope).toBe(
      "private",
    );
  });
});
