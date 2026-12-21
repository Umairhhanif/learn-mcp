import { describe, expect, it } from "vitest";
import { createServer } from "../src/index";
import {
  ApproveReportInputSchema,
  approveReport,
  formatReportStatus,
  GenerateSalesReportInputSchema,
  GetReportStatusInputSchema,
  ReportInputError,
  ReportPermissionError,
  StartSalesReportInputSchema,
  startSalesReport,
} from "../src/sales-reports";
import { connectInMemory } from "./mcp-client";

describe("sales report tool inputs", () => {
  it("start_sales_report takes only a whole year and refuses company or user ids", () => {
    expect(StartSalesReportInputSchema.parse({ year: 2025 })).toEqual({
      year: 2025,
    });
    expect(StartSalesReportInputSchema.safeParse({}).success).toBe(false);
    expect(StartSalesReportInputSchema.safeParse({ year: 1999 }).success).toBe(
      false,
    );
    expect(StartSalesReportInputSchema.safeParse({ year: 2101 }).success).toBe(
      false,
    );
    expect(StartSalesReportInputSchema.safeParse({ year: 2025.5 }).success).toBe(
      false,
    );
    expect(
      StartSalesReportInputSchema.safeParse({ year: "2025" }).success,
    ).toBe(false);
    expect(
      StartSalesReportInputSchema.safeParse({ year: 2025, orgId: "org-b" })
        .success,
    ).toBe(false);
    expect(
      StartSalesReportInputSchema.safeParse({ year: 2025, userId: "user-b" })
        .success,
    ).toBe(false);
  });

  it("generate_sales_report allows a multi-month period and refuses out-of-range values", () => {
    expect(GenerateSalesReportInputSchema.parse({ year: 2025 })).toEqual({
      year: 2025,
      months: 12,
    });
    expect(
      GenerateSalesReportInputSchema.parse({ year: 2025, months: 18 }),
    ).toEqual({ year: 2025, months: 18 });
    expect(
      GenerateSalesReportInputSchema.safeParse({ year: 2025, months: 0 })
        .success,
    ).toBe(false);
    expect(
      GenerateSalesReportInputSchema.safeParse({ year: 2025, months: 25 })
        .success,
    ).toBe(false);
    expect(
      GenerateSalesReportInputSchema.safeParse({ year: 2025, months: 1.5 })
        .success,
    ).toBe(false);
    expect(
      GenerateSalesReportInputSchema.safeParse({ year: 2025, orgId: "org-b" })
        .success,
    ).toBe(false);
  });

  it("get_report_status takes only a run id and refuses company or user ids", () => {
    expect(GetReportStatusInputSchema.parse({ runId: " rpt_1 " })).toEqual({
      runId: "rpt_1",
    });
    expect(GetReportStatusInputSchema.safeParse({}).success).toBe(false);
    expect(
      GetReportStatusInputSchema.safeParse({ runId: "   " }).success,
    ).toBe(false);
    expect(
      GetReportStatusInputSchema.safeParse({ runId: "x".repeat(101) }).success,
    ).toBe(false);
    expect(
      GetReportStatusInputSchema.safeParse({
        runId: "rpt_1",
        orgId: "org-b",
      }).success,
    ).toBe(false);
    expect(
      GetReportStatusInputSchema.safeParse({
        runId: "rpt_1",
        userId: "user-b",
      }).success,
    ).toBe(false);
  });

  it("refuses a role that may not start reports and a year out of range before touching the database", async () => {
    const tenant = {
      userId: "user-guest",
      orgId: "org-a",
      role: "guest",
      tier: "shared" as const,
    };
    await expect(startSalesReport(tenant, { year: 2025 })).rejects.toThrow(
      ReportInputError,
    );
    await expect(
      startSalesReport({ ...tenant, role: "member" }, { year: 1999 }),
    ).rejects.toThrow(ReportInputError);
  });
});

describe("sales report tool surface", () => {
  it("registers start_sales_report as a write tool and get_report_status as read-only", async () => {
    const client = await connectInMemory(
      createServer({
        userId: "user-tool",
        orgId: "org-tool",
        role: "member",
        tier: "shared",
      }),
    );
    try {
      const listed = await client.rpc("tools/list");
      const tools = (listed.result?.tools ?? []) as Array<{
        name: string;
        annotations?: {
          readOnlyHint?: boolean;
          destructiveHint?: boolean;
          idempotentHint?: boolean;
        };
      }>;
      const start = tools.find((entry) => entry.name === "start_sales_report");
      expect(start).toBeTruthy();
      expect(start?.annotations?.readOnlyHint).toBe(false);
      expect(start?.annotations?.destructiveHint).toBe(false);
      expect(start?.annotations?.idempotentHint).toBe(false);

      const status = tools.find((entry) => entry.name === "get_report_status");
      expect(status).toBeTruthy();
      expect(status?.annotations?.readOnlyHint).toBe(true);

      const approve = tools.find((entry) => entry.name === "approve_report");
      expect(approve).toBeTruthy();
      expect(approve?.annotations?.readOnlyHint).toBe(false);
      expect(approve?.annotations?.destructiveHint).toBe(false);
      expect(approve?.annotations?.idempotentHint).toBe(false);

      const task = tools.find((entry) => entry.name === "generate_sales_report");
      expect(task).toBeTruthy();
      expect(task?.annotations?.readOnlyHint).toBe(false);
      expect(task?.annotations?.destructiveHint).toBe(false);
      expect(task?.annotations?.idempotentHint).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("points generate_sales_report at the fallback tools when the client lacks Tasks", async () => {
    const client = await connectInMemory(
      createServer({
        userId: "user-tool",
        orgId: "org-tool",
        role: "member",
        tier: "shared",
      }),
    );
    try {
      const reply = await client.rpc("tools/call", {
        name: "generate_sales_report",
        arguments: { year: 2025 },
      });
      expect(reply.result?.isError).toBe(true);
      const text = JSON.stringify(reply.result?.content);
      expect(text).toContain("start_sales_report");
      expect(text).toContain("get_report_status");
    } finally {
      await client.close();
    }
  });
});

describe("approve_report checks before any database work", () => {
  it("takes only a run id and refuses company or user ids", () => {
    expect(ApproveReportInputSchema.parse({ runId: " rpt_1 " })).toEqual({
      runId: "rpt_1",
    });
    expect(ApproveReportInputSchema.safeParse({}).success).toBe(false);
    expect(
      ApproveReportInputSchema.safeParse({ runId: "rpt_1", orgId: "org-b" })
        .success,
    ).toBe(false);
    expect(
      ApproveReportInputSchema.safeParse({ runId: "rpt_1", userId: "user-b" })
        .success,
    ).toBe(false);
  });

  it("refuses a member and a guest, and a missing run id, before touching the database", async () => {
    for (const role of ["member", "guest"]) {
      await expect(
        approveReport(
          { userId: "user-1", orgId: "org-a", role, tier: "shared" },
          "rpt_1",
        ),
      ).rejects.toThrow(ReportPermissionError);
    }
    await expect(
      approveReport(
        { userId: "admin-1", orgId: "org-a", role: "admin", tier: "shared" },
        "   ",
      ),
    ).rejects.toThrow(ReportInputError);
  });
});

describe("report status text", () => {
  it("shows the step, error and a short summary in plain words", () => {
    const text = formatReportStatus({
      runId: "rpt_1",
      year: 2025,
      months: 12,
      status: "published",
      currentStep: "published",
      pagesDone: 2,
      finished: true,
      error: null,
      refusedReason: null,
      expiredReason: null,
      cancelledReason: null,
      summary: {
        currency: "PKR",
        ordersCounted: 4,
        totals: { revenue: 85, orders: 4, units: 11 },
        topProduct: {
          productId: "p1",
          productName: "Coffee",
          units: 6,
          revenue: 60,
        },
        topCustomer: {
          customerId: "c1",
          customerName: "Alice",
          orders: 3,
          revenue: 75,
        },
      },
    });
    expect(text).toContain("published");
    expect(text).toContain("step published");
    expect(text).toContain("2 page(s)");
    expect(text).toContain("4 orders, revenue PKR 85.00, 11 units");
    expect(text).toContain("Top product: Coffee");
    expect(text).toContain("Top customer: Alice");
  });

  it("shows a failed step, the error and what to do next", () => {
    const text = formatReportStatus({
      runId: "rpt_2",
      year: 2025,
      months: 12,
      status: "failed",
      currentStep: "load-orders-page-2",
      pagesDone: 2,
      finished: true,
      error: "Neon timeout",
      refusedReason: null,
      expiredReason: null,
      cancelledReason: null,
      summary: null,
    });
    expect(text).toContain("failed");
    expect(text).toContain("step load-orders-page-2");
    expect(text).toContain("Error: Neon timeout");
    expect(text).toContain("start_sales_report");
  });

  it("shows an expired run with its reason", () => {
    const text = formatReportStatus({
      runId: "rpt_3",
      year: 2025,
      months: 12,
      status: "expired",
      currentStep: "expired",
      pagesDone: 2,
      finished: true,
      error: null,
      refusedReason: null,
      expiredReason:
        "No approval arrived within 3 days; the report expired and was not published.",
      cancelledReason: null,
      summary: null,
    });
    expect(text).toContain("expired");
    expect(text).toContain("Expired: No approval arrived within 3 days");
  });

  it("shows a cancelled run, its reason and a longer period", () => {
    const text = formatReportStatus({
      runId: "rpt_4",
      year: 2025,
      months: 18,
      status: "cancelled",
      currentStep: "cancelled",
      pagesDone: 1,
      finished: true,
      error: null,
      refusedReason: null,
      expiredReason: null,
      cancelledReason: "The user cancelled the task with tasks/cancel.",
      summary: null,
    });
    expect(text).toContain("cancelled");
    expect(text).toContain("Period: 18 months starting 2025-01.");
    expect(text).toContain(
      "Cancelled: The user cancelled the task with tasks/cancel.",
    );
  });
});
