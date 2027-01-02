import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/index";
import {
  isCompanyAdmin,
  listCompanies,
  listCompanyMembers,
  resolveTenant,
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
} from "../src/tenant";
import * as schema from "../src/db/schema";
import { connectInMemory } from "./mcp-client";
import { db, migrate, seedCompany } from "./auth-db";

// Raw TypeScript source, bundled by Vite so the scan runs in Workers tests too.
const srcSources = import.meta.glob("../src/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

beforeAll(async () => {
  await migrate();
  await seedCompany("org-a", "user-a", "member");
  await seedCompany("org-a", "user-admin", "admin");
  await seedCompany("org-a", "user-demoted", "admin");
  await seedCompany("org-a", "user-removed", "member");
  await seedCompany("org-b", "user-c", "owner");
  await seedCompany("org-e", "user-e", "owner", { tier: "enterprise" });
});

describe("tenant resolution", () => {
  it("reads the current role and the tier from the database", async () => {
    expect(await resolveTenant("org-a", "user-a")).toEqual({
      userId: "user-a",
      orgId: "org-a",
      role: "member",
      tier: "shared",
    });
    // The company's own record can move it to the enterprise tier.
    expect(await resolveTenant("org-e", "user-e")).toEqual({
      userId: "user-e",
      orgId: "org-e",
      role: "owner",
      tier: "enterprise",
    });
  });

  it("returns null for someone who is not a member", async () => {
    expect(await resolveTenant("org-b", "user-a")).toBeNull();
  });

  it("refuses a token whose membership was removed", async () => {
    await db
      .delete(schema.member)
      .where(
        and(
          eq(schema.member.organizationId, "org-a"),
          eq(schema.member.userId, "user-removed"),
        ),
      );
    // The token itself is unchanged; the next request finds no membership.
    expect(await resolveTenant("org-a", "user-removed")).toBeNull();
  });

  it("reads a demoted admin's new role on the next call", async () => {
    await db
      .update(schema.member)
      .set({ role: "member" })
      .where(
        and(
          eq(schema.member.organizationId, "org-a"),
          eq(schema.member.userId, "user-demoted"),
        ),
      );
    const tenant = await resolveTenant("org-a", "user-demoted");
    expect(tenant?.role).toBe("member");
    expect(tenant && isCompanyAdmin(tenant)).toBe(false);
  });

  it("refuses the admin-only tool to a former admin", async () => {
    const client = await connectInMemory(
      createServer({
        userId: "user-demoted",
        orgId: "org-a",
        role: "member",
        tier: "shared",
      }),
    );
    try {
      const reply = await client.rpc("tools/call", {
        name: "list_company_members",
        arguments: {},
      });
      const result = (reply.result ?? {}) as { isError?: boolean };
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("lists only the companies the user belongs to", async () => {
    const companies = await listCompanies("user-a");
    expect(companies.map((company) => company.id)).toEqual(["org-a"]);
  });

  it("treats owner and admin as admin, and member as not", () => {
    const base = { userId: "u", orgId: "o", tier: "shared" as const };
    expect(isCompanyAdmin({ ...base, role: "admin" })).toBe(true);
    expect(isCompanyAdmin({ ...base, role: "owner" })).toBe(true);
    expect(isCompanyAdmin({ ...base, role: "member" })).toBe(false);
  });

  it("lists only the members of the given company", async () => {
    const members = await listCompanyMembers("org-a");
    expect(members.map((member) => member.id).sort()).toEqual([
      "user-a",
      "user-admin",
      "user-demoted",
    ]);
  });
});

describe("tenant-scoped names", () => {
  const tenant = {
    orgId: "org-a",
    userId: "user-a",
    role: "member",
    tier: "shared" as const,
  };

  it("builds KV keys that start with the company", () => {
    expect(tenantKey(tenant, "settings")).toBe("org:org-a:settings");
    expect(tenantKey(tenant, "skill", "triage")).toBe("org:org-a:skill:triage");
  });

  it("refuses empty or ambiguous key parts", () => {
    expect(() => tenantKey(tenant)).toThrow(/at least one/);
    expect(() => tenantKey(tenant, "")).toThrow(/not safe/);
    expect(() => tenantKey(tenant, "a:b")).toThrow(/not safe/);
  });

  it("names a Durable Object from the company and user", () => {
    expect(tenantObjectName(tenant)).toBe("org:org-a:user:user-a");
    expect(tenantObjectName(tenant)).not.toBe(
      tenantObjectName({ ...tenant, userId: "user-b" }),
    );
  });

  it("builds every KV key and Durable Object name through a tenant helper", () => {
    let kvCalls = 0;
    let userStateCalls = 0;
    let companyEventsCalls = 0;
    for (const [name, raw] of Object.entries(srcSources)) {
      const source = raw.replace(/\s+/g, " ");
      for (const match of source.matchAll(
        /env\.COMPANY_SETTINGS\.(?:get|put|delete|list)\( ?([A-Za-z0-9_]+)\(/g,
      )) {
        kvCalls++;
        expect(match[1], name).toBe("cacheKey");
      }
      for (const match of source.matchAll(
        /env\.USER_STATE\.getByName\( ?([A-Za-z0-9_]+)\(/g,
      )) {
        userStateCalls++;
        expect(match[1], name).toBe("tenantObjectName");
      }
      for (const match of source.matchAll(
        /env\.COMPANY_EVENTS\.getByName\( ?([A-Za-z0-9_]+)\(/g,
      )) {
        companyEventsCalls++;
        expect(match[1], name).toBe("companyObjectName");
      }
    }
    expect(kvCalls).toBeGreaterThan(0);
    expect(userStateCalls).toBeGreaterThan(0);
    expect(companyEventsCalls).toBeGreaterThan(0);
  });

  it("builds the envelope later background work must carry", () => {
    expect(tenantEnvelope(tenant, "req-1")).toEqual({
      orgId: "org-a",
      userId: "user-a",
      requestId: "req-1",
    });
    expect(() => tenantEnvelope(tenant, " ")).toThrow(/requestId/);
  });
});

describe("no tool accepts a company or user id", () => {
  it("has no org_id or user_id property in any registered tool's input", async () => {
    const client = await connectInMemory(
      createServer({
        userId: "user-a",
        orgId: "org-a",
        role: "member",
        tier: "shared",
      }),
    );
    try {
      const listed = await client.rpc("tools/list");
      const tools = (listed.result?.tools ?? []) as Array<{
        name: string;
        inputSchema?: { properties?: Record<string, unknown> };
      }>;
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        const properties = Object.keys(tool.inputSchema?.properties ?? {});
        expect(
          properties.filter((key) =>
            /^(org|organization|tenant|company|user)(_?id|id)$/i.test(key),
          ),
          `${tool.name} must not take a company or user id`,
        ).toEqual([]);
      }

      // A tool argument that names another company is rejected outright.
      const reply = await client.rpc("tools/call", {
        name: "describe_schema",
        arguments: { orgId: "org-b" },
      });
      const result = (reply.result ?? {}) as { isError?: boolean };
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});
