import { describe, expect, it } from "vitest";
import { createServer } from "../src/index";
import { connectInMemory } from "./mcp-client";

const tenant = {
  userId: "user-a",
  orgId: "org-a",
  role: "member",
  tier: "shared" as const,
};

type ListedResource = { uri: string; name: string };
type ListedTool = {
  name: string;
  _meta?: { ui?: { resourceUri?: string } };
  outputSchema?: {
    type?: string;
    properties?: Record<string, unknown>;
    required?: string[];
  };
};

describe("MCP Apps widgets", () => {
  it("serves each screen as self-contained MCP App HTML", async () => {
    const client = await connectInMemory(createServer(tenant));
    try {
      const listed = await client.rpc("resources/list");
      const resources = (listed.result?.resources ??
        []) as ListedResource[];
      const widgetUris = [
        "ui://widgets/order-form.html",
        "ui://widgets/orders-table.html",
        "ui://widgets/sales-chart.html",
        "ui://widgets/task-status.html",
      ];
      expect(resources.map((resource) => resource.uri).sort()).toEqual(
        [
          ...widgetUris,
          // Skills are ordinary resources too, so a client without the
          // Skills extension can still discover them.
          "skill://company-playbook/SKILL.md",
          "skill://monthly-sales-review/SKILL.md",
        ].sort(),
      );

      for (const resource of resources.filter((resource) =>
        resource.uri.startsWith("ui://"),
      )) {
        const read = await client.rpc("resources/read", {
          uri: resource.uri,
        });
        const contents = (read.result?.contents ?? []) as Array<{
          mimeType?: string;
          text?: string;
        }>;
        const page = contents[0];
        expect(page?.mimeType).toBe("text/html;profile=mcp-app");
        expect(page?.text).toContain("<!doctype html>");
        // Self-contained: the sandbox blocks outside scripts, so nothing may
        // load from a CDN or any other origin.
        expect(page?.text).not.toMatch(/<(script|link)[^>]+(src|href)="https?:/);
      }
    } finally {
      await client.close();
    }
  });

  it("links each data tool to its screen", async () => {
    const client = await connectInMemory(createServer(tenant));
    try {
      const listed = await client.rpc("tools/list");
      const tools = (listed.result?.tools ?? []) as ListedTool[];
      const screenOf = (name: string) =>
        tools.find((tool) => tool.name === name)?._meta?.ui?.resourceUri;
      expect(screenOf("list_orders")).toBe(
        "ui://widgets/orders-table.html",
      );
      expect(screenOf("get_sales_summary")).toBe(
        "ui://widgets/sales-chart.html",
      );
      expect(screenOf("create_order")).toBe("ui://widgets/order-form.html");
      expect(screenOf("generate_sales_report")).toBe(
        "ui://widgets/task-status.html",
      );
      expect(screenOf("start_sales_report")).toBe(
        "ui://widgets/task-status.html",
      );
      expect(screenOf("get_report_status")).toBe(
        "ui://widgets/task-status.html",
      );
    } finally {
      await client.close();
    }
  });

  it("declares the structured payload fields each screen reads", async () => {
    const client = await connectInMemory(createServer(tenant));
    try {
      const listed = await client.rpc("tools/list");
      const tools = (listed.result?.tools ?? []) as ListedTool[];
      const contract: Record<string, string[]> = {
        list_orders: ["orders", "nextCursor"],
        get_sales_summary: ["groupBy", "rows"],
        create_order: ["orderId", "orderDate", "customerId", "total"],
        start_sales_report: ["runId", "year", "status"],
        get_report_status: [
          "runId",
          "year",
          "months",
          "status",
          "currentStep",
          "pagesDone",
          "finished",
          "error",
          "refusedReason",
          "expiredReason",
          "cancelledReason",
          "summary",
        ],
      };
      for (const [name, fields] of Object.entries(contract)) {
        const tool = tools.find((candidate) => candidate.name === name);
        expect(tool, name).toBeDefined();
        expect(tool!.outputSchema?.type, name).toBe("object");
        for (const field of fields) {
          expect(tool!.outputSchema?.properties, `${name}.${field}`).toHaveProperty(
            field,
          );
          expect(tool!.outputSchema?.required, `${name}.${field}`).toContain(
            field,
          );
        }
      }

      // generate_sales_report returns the Tasks handle, whose shape is the
      // Tasks extension's, so it ships no outputSchema.
      const taskTool = tools.find(
        (candidate) => candidate.name === "generate_sales_report",
      );
      expect(taskTool?.outputSchema).toBeUndefined();
    } finally {
      await client.close();
    }
  });
});
