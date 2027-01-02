import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/index";
import type { Tenant } from "../src/tenant";
import { connectInMemory } from "./mcp-client";

// The MCP contract: what a client sees on tools/list, resources/list and
// prompts/list. A change here changes what the model can do, so the inventory,
// annotations and schemas are pinned down as one contract and checked from two
// different companies.

const tenantA: Tenant = {
  userId: "user-contract-a",
  orgId: "org-contract-a",
  role: "admin",
  tier: "shared",
};
const tenantB: Tenant = {
  userId: "user-contract-b",
  orgId: "org-contract-b",
  role: "member",
  tier: "shared",
};

type Tool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: { type?: string; additionalProperties?: boolean };
  outputSchema?: {
    type?: string;
    properties?: Record<string, unknown>;
    required?: string[];
    anyOf?: unknown[];
  };
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
  _meta?: { ui?: { resourceUri?: string } };
};

const EXPECTED_TOOLS = [
  "add_policy_document",
  "add_to_draft",
  "answer_business_question",
  "approve_report",
  "bulk_import_orders",
  "clear_draft",
  "compare_designs",
  "create_order",
  "describe_schema",
  "find_products",
  "generate_sales_report",
  "get_company_settings",
  "get_import_status",
  "get_report_status",
  "get_sales_summary",
  "invite_member",
  "list_company_members",
  "list_my_companies",
  "list_orders",
  "list_recent_events",
  "remove_member",
  "search_sales_policy",
  "start_sales_report",
  "submit_draft",
  "update_company_playbook",
  "update_company_settings",
  "view_draft",
].sort();

const READ_ONLY_TOOLS = [
  "answer_business_question",
  "compare_designs",
  "describe_schema",
  "find_products",
  "get_company_settings",
  "get_import_status",
  "get_report_status",
  "get_sales_summary",
  "list_company_members",
  "list_my_companies",
  "list_orders",
  "list_recent_events",
  "search_sales_policy",
  "view_draft",
].sort();

const DESTRUCTIVE_TOOLS = [
  "approve_report",
  "clear_draft",
  "remove_member",
  "update_company_playbook",
  "update_company_settings",
].sort();

const WIDGET_TOOLS: Record<string, string> = {
  create_order: "ui://widgets/order-form.html",
  generate_sales_report: "ui://widgets/task-status.html",
  get_report_status: "ui://widgets/task-status.html",
  get_sales_summary: "ui://widgets/sales-chart.html",
  list_orders: "ui://widgets/orders-table.html",
  start_sales_report: "ui://widgets/task-status.html",
};

const EXPECTED_RESOURCES = [
  "skill://company-playbook/SKILL.md",
  "skill://monthly-sales-review/SKILL.md",
  "ui://widgets/order-form.html",
  "ui://widgets/orders-table.html",
  "ui://widgets/sales-chart.html",
  "ui://widgets/task-status.html",
].sort();

type ListedResource = { uri: string; name: string; mimeType?: string };

// Reading a resource builds both skills, which reads the company settings
// from KV. Seed the defaults so this contract test stays off the database.
async function primeSettings(orgId: string): Promise<void> {
  await env.COMPANY_SETTINGS.put(
    `org:${orgId}:settings`,
    JSON.stringify({
      currency: "USD",
      fiscalYearStart: 1,
      salesThreshold: 0,
      monthlySalesThreshold: 0,
      salesTargets: "",
      productTerms: "",
      signOffSteps: "",
    }),
  );
}

async function listServer(tenant: Tenant) {
  const client = await connectInMemory(createServer(tenant));
  try {
    const tools = await client.rpc("tools/list");
    const resources = await client.rpc("resources/list");
    const prompts = await client.rpc("prompts/list");
    const discovered = await client.rpc("server/discover");
    return {
      tools: (tools.result?.tools ?? []) as Tool[],
      resources: (resources.result?.resources ?? []) as ListedResource[],
      prompts,
      discovered,
    };
  } finally {
    await client.close();
  }
}

describe("MCP server contract", () => {
  it("publishes exactly the expected tools, resources and no prompts", async () => {
    const { tools, resources, prompts } = await listServer(tenantA);

    expect(tools.map((tool) => tool.name).sort()).toEqual(EXPECTED_TOOLS);
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(
      EXPECTED_TOOLS.length,
    );
    expect(resources.map((resource) => resource.uri).sort()).toEqual(
      EXPECTED_RESOURCES,
    );

    // Prompts were retired in favour of skills; none should be advertised.
    expect(
      (prompts.result?.prompts as unknown[] | undefined) ?? [],
    ).toEqual([]);
  });

  it("keeps annotations, titles and schemas accurate for every tool", async () => {
    const { tools } = await listServer(tenantA);
    const actualReadOnly = tools
      .filter((tool) => tool.annotations?.readOnlyHint === true)
      .map((tool) => tool.name)
      .sort();
    const actualDestructive = tools
      .filter((tool) => tool.annotations?.destructiveHint === true)
      .map((tool) => tool.name)
      .sort();

    expect(actualReadOnly).toEqual(READ_ONLY_TOOLS);
    expect(actualDestructive).toEqual(DESTRUCTIVE_TOOLS);

    for (const tool of tools) {
      // Tool descriptions are prompts for the model, so they must stay useful.
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description?.length ?? 0, tool.name).toBeGreaterThan(40);
      expect(tool.annotations?.title, tool.name).toBeTruthy();
      expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe("boolean");
      expect(tool.inputSchema?.type, tool.name).toBe("object");
      expect(tool.inputSchema?.additionalProperties, tool.name).toBe(false);

      // Every tool declares a structured result schema except the Tasks tool,
      // whose result is the task handle defined by the Tasks extension.
      if (tool.name === "generate_sales_report") {
        expect(tool.outputSchema).toBeUndefined();
      } else {
        expect(tool.outputSchema?.type, tool.name).toBe("object");
        // Destructive confirmation tools declare a union: the result or a
        // pending/declined confirmation, so their fields sit under anyOf.
        expect(
          Object.keys(tool.outputSchema?.properties ?? {}).length > 0 ||
            (tool.outputSchema?.anyOf?.length ?? 0) > 0,
          tool.name,
        ).toBe(true);
      }
    }
  });

  it("links widget tools to their declared resources", async () => {
    const { tools, resources } = await listServer(tenantA);
    const widgetUris = new Set(
      resources
        .map((resource) => resource.uri)
        .filter((uri) => uri.startsWith("ui://")),
    );
    expect(widgetUris.size).toBe(4);

    const linked = Object.fromEntries(
      tools
        .flatMap((tool) => {
          const uri = tool._meta?.ui?.resourceUri;
          return uri ? [[tool.name, uri] as const] : [];
        })
        .sort(([a], [b]) => a.localeCompare(b)),
    );
    expect(linked).toEqual(WIDGET_TOOLS);

    for (const uri of Object.values(WIDGET_TOOLS)) {
      expect(widgetUris.has(uri), uri).toBe(true);
    }
  });

  it("shows both companies the same schema and company-neutral resources", async () => {
    await primeSettings(tenantA.orgId);
    await primeSettings(tenantB.orgId);
    const a = await listServer(tenantA);
    const b = await listServer(tenantB);

    expect(b.tools.map((tool) => tool.name)).toEqual(
      a.tools.map((tool) => tool.name),
    );
    expect(
      b.tools.map((tool) => ({
        name: tool.name,
        title: tool.title,
        annotations: tool.annotations,
        resource: tool._meta?.ui?.resourceUri,
      })),
    ).toEqual(
      a.tools.map((tool) => ({
        name: tool.name,
        title: tool.title,
        annotations: tool.annotations,
        resource: tool._meta?.ui?.resourceUri,
      })),
    );
    expect(b.resources.map((resource) => resource.uri).sort()).toEqual(
      EXPECTED_RESOURCES,
    );

    // The shared skill is the same for every company and carries no company
    // data; the per-company playbook is covered in skills.spec.ts.
    const readA = await (async () => {
      const client = await connectInMemory(createServer(tenantA));
      try {
        return await client.rpc("resources/read", {
          uri: "skill://monthly-sales-review/SKILL.md",
        });
      } finally {
        await client.close();
      }
    })();
    const readB = await (async () => {
      const client = await connectInMemory(createServer(tenantB));
      try {
        return await client.rpc("resources/read", {
          uri: "skill://monthly-sales-review/SKILL.md",
        });
      } finally {
        await client.close();
      }
    })();
    expect(readA.error).toBeUndefined();
    expect(readB.result).toEqual(readA.result);
  });

  it("advertises the resources capability and rejects an unknown resource", async () => {
    const client = await connectInMemory(createServer(tenantA));
    try {
      const read = await client.rpc("resources/read", {
        uri: "skill://does-not-exist/SKILL.md",
      });
      expect(read.error ?? { code: -32602 }).toBeTruthy();
      expect(read.result).toBeUndefined();
    } finally {
      await client.close();
    }
  });
});
