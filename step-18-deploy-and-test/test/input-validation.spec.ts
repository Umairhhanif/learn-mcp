import { describe, expect, it } from "vitest";
import { createServer } from "../src/index";
import { connectInMemory } from "./mcp-client";

// Prompt 5 (R9): every tool declares a strict object input schema, rejects an
// unknown key before its handler runs, and rejects values outside its limits.

const tenant = {
  userId: "user-validation",
  orgId: "org-validation",
  role: "admin",
  tier: "shared" as const,
};

type Tool = {
  name: string;
  inputSchema?: {
    type?: string;
    additionalProperties?: boolean;
    properties?: Record<string, unknown>;
    required?: string[];
  };
};

describe("strict tool input validation", () => {
  it("publishes a strict object schema for every tool and rejects unknown keys", async () => {
    const client = await connectInMemory(createServer(tenant));
    try {
      const listed = await client.rpc("tools/list");
      const tools = (listed.result?.tools ?? []) as Tool[];
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(tool.inputSchema?.type, tool.name).toBe("object");
        expect(tool.inputSchema?.additionalProperties, tool.name).toBe(false);
      }

      const noArgTools = tools
        .filter((tool) => (tool.inputSchema?.required ?? []).length === 0)
        .map((tool) => tool.name);
      expect(noArgTools.length).toBeGreaterThan(0);
      for (const name of noArgTools) {
        const reply = await client.rpc("tools/call", {
          name,
          arguments: { unexpected: true },
        });
        const result = (reply.result ?? {}) as { isError?: boolean };
        expect(result.isError, name).toBe(true);
      }
    } finally {
      await client.close();
    }
  });

  it("rejects malformed and oversized values before touching data", async () => {
    const client = await connectInMemory(createServer(tenant));
    const cases: Array<[string, Record<string, unknown>]> = [
      ["search_sales_policy", { question: "a" }],
      ["find_products", { query: "x".repeat(201) }],
      ["get_sales_summary", { groupBy: "everything" }],
      [
        "answer_business_question",
        {
          question: "monthly_revenue",
          period: { from: "not-a-date", to: "2025-01-01" },
        },
      ],
      ["describe_schema", { orgId: "org-b" }],
    ];
    try {
      for (const [name, args] of cases) {
        const reply = await client.rpc("tools/call", {
          name,
          arguments: args,
        });
        const result = (reply.result ?? {}) as { isError?: boolean };
        expect(result.isError, name).toBe(true);
      }
    } finally {
      await client.close();
    }
  });
});
