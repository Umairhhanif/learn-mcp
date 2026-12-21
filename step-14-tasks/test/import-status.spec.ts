import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newImportId, recordImport } from "../src/db/imports";
import { createServer } from "../src/index";
import {
  GetImportStatusInputSchema,
  GetImportStatusOutputSchema,
  getImportStatus,
  IMPORT_FAILURES_SHOWN,
} from "../src/order-imports";
import { connectInMemory } from "./mcp-client";
import {
  createTestDatabase,
  setTenant,
  type TestDatabase,
} from "./helpers/test-db";

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  (env as Env & { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL;
const describeDb = testDatabaseUrl ? describe : describe.skip;

function toolResult(reply: { result?: Record<string, unknown> }) {
  return (reply.result ?? {}) as {
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: unknown;
  };
}

async function insertFailures(
  testDb: TestDatabase,
  orgId: string,
  importId: string,
  failures: Array<{ rowNumber: number; reason: string }>,
): Promise<void> {
  await setTenant(testDb.client, orgId);
  for (const failure of failures) {
    await testDb.client.query(
      `INSERT INTO import_failures (org_id, import_id, row_number, reason)
       VALUES ($1, $2, $3, $4)`,
      [orgId, importId, failure.rowNumber, failure.reason],
    );
  }
}

describe("get_import_status input", () => {
  it("takes only an importId and refuses company or user ids", () => {
    expect(GetImportStatusInputSchema.parse({ importId: " imp-1 " })).toEqual({
      importId: "imp-1",
    });
    expect(GetImportStatusInputSchema.safeParse({}).success).toBe(false);
    expect(
      GetImportStatusInputSchema.safeParse({ importId: "   " }).success,
    ).toBe(false);
    expect(
      GetImportStatusInputSchema.safeParse({
        importId: "imp-1",
        orgId: "org-status-b",
      }).success,
    ).toBe(false);
    expect(
      GetImportStatusInputSchema.safeParse({
        importId: "imp-1",
        userId: "user-b",
      }).success,
    ).toBe(false);
    expect(
      GetImportStatusInputSchema.safeParse({ importId: "x".repeat(129) })
        .success,
    ).toBe(false);
  });
});

describeDb("get_import_status with a real scratch database", () => {
  let testDb: TestDatabase;
  let previousDatabaseUrl: string | undefined;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = testDb.connectionString;
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined)
      Reflect.deleteProperty(process.env, "DATABASE_URL");
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (testDb) await testDb.drop();
  });

  it("lists failed rows with reasons, caps the list at 20, and counts the rest", async () => {
    const orgId = "org-status-a";
    const userId = "user-a";
    const importId = newImportId();
    await recordImport(
      { orgId, userId },
      { importId, requestId: "req-status-1", rowsTotal: 30 },
      testDb.connectionString,
    );
    await insertFailures(
      testDb,
      orgId,
      importId,
      Array.from({ length: 25 }, (_, index) => ({
        rowNumber: index + 2,
        reason: `Row ${index + 2} is invalid`,
      })),
    );
    await setTenant(testDb.client, orgId);
    await testDb.client.query(
      `UPDATE imports SET rows_failed = 25, updated_at = now()
       WHERE org_id = $1 AND import_id = $2`,
      [orgId, importId],
    );

    const status = await getImportStatus({ orgId, userId }, importId, {
      connectionString: testDb.connectionString,
    });
    expect(status).not.toBeNull();
    expect(GetImportStatusOutputSchema.parse(status)).toEqual(status);
    expect(status).toMatchObject({
      importId,
      status: "processing",
      finished: false,
      rowsTotal: 30,
      rowsDone: 0,
      rowsFailed: 25,
      refusedReason: null,
      failureCount: 25,
      failuresTruncated: true,
    });
    expect(status!.failures).toHaveLength(IMPORT_FAILURES_SHOWN);
    expect(status!.failures.map((failure) => failure.rowNumber)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 2),
    );
    expect(status!.failures[19]).toEqual({
      rowNumber: 21,
      reason: "Row 21 is invalid",
    });
  });

  it("hides an import from another user in the same company and from another company", async () => {
    const orgId = "org-status-a";
    const userId = "user-a";
    const importId = newImportId();
    await recordImport(
      { orgId, userId },
      { importId, requestId: "req-status-2", rowsTotal: 1 },
      testDb.connectionString,
    );

    expect(
      await getImportStatus({ orgId, userId: "user-b" }, importId, {
        connectionString: testDb.connectionString,
      }),
    ).toBeNull();
    expect(
      await getImportStatus({ orgId: "org-status-b", userId }, importId, {
        connectionString: testDb.connectionString,
      }),
    ).toBeNull();
    expect(
      await getImportStatus({ orgId, userId }, importId, {
        connectionString: testDb.connectionString,
      }),
    ).not.toBeNull();
  });

  it("reports finished and refused imports through the tool with readable reasons", async () => {
    const orgId = "org-status-a";
    const userId = "user-a";
    const owner = { userId, orgId, role: "member", tier: "shared" as const };

    const withErrorsId = newImportId();
    const completedId = newImportId();
    const refusedId = newImportId();
    const otherUserId = newImportId();
    await setTenant(testDb.client, orgId);
    await testDb.client.query(
      `INSERT INTO imports
         (org_id, import_id, user_id, request_id, status, rows_total,
          rows_done, rows_failed, refused_reason)
       VALUES
         ($1, $2, $3, 'req-status-3', 'completed_with_errors', 4, 2, 2, NULL),
         ($1, $4, $3, 'req-status-4', 'completed', 1, 1, 0, NULL),
         ($1, $5, $3, 'req-status-5', 'refused', 2, 0, 0,
          'The user who started the import is no longer a member of this company.'),
         ($1, $6, 'user-b', 'req-status-6', 'processing', 1, 0, 0, NULL)`,
      [orgId, withErrorsId, userId, completedId, refusedId, otherUserId],
    );
    await insertFailures(testDb, orgId, withErrorsId, [
      { rowNumber: 4, reason: "customer_id does not exist in this company." },
      { rowNumber: 5, reason: "quantity must be a whole number from 1 to 10000." },
    ]);

    const client = await connectInMemory(createServer(owner));
    try {
      const listed = await client.rpc("tools/list");
      const tools = (listed.result?.tools ?? []) as Array<{
        name: string;
        annotations?: { readOnlyHint?: boolean };
      }>;
      const tool = tools.find((entry) => entry.name === "get_import_status");
      expect(tool).toBeTruthy();
      expect(tool?.annotations?.readOnlyHint).toBe(true);

      const withErrors = toolResult(
        await client.rpc("tools/call", {
          name: "get_import_status",
          arguments: { importId: withErrorsId },
        }),
      );
      expect(withErrors.isError, withErrors.content?.[0]?.text).toBeUndefined();
      expect(GetImportStatusOutputSchema.parse(withErrors.structuredContent))
        .toMatchObject({
          importId: withErrorsId,
          status: "completed_with_errors",
          finished: true,
          rowsTotal: 4,
          rowsDone: 2,
          rowsFailed: 2,
          failureCount: 2,
          failuresTruncated: false,
        });
      expect(withErrors.structuredContent).toMatchObject({
        failures: [
          {
            rowNumber: 4,
            reason: "customer_id does not exist in this company.",
          },
          {
            rowNumber: 5,
            reason: "quantity must be a whole number from 1 to 10000.",
          },
        ],
      });
      const withErrorsText = withErrors.content?.[0]?.text ?? "";
      expect(withErrorsText).toContain(
        "completed_with_errors (finished) - 2/4 rows saved, 2 failed",
      );
      expect(withErrorsText).toContain(
        "- Row 4: customer_id does not exist in this company.",
      );
      expect(withErrorsText).toContain("Showing 2 of 2 failed row(s)");

      const completed = toolResult(
        await client.rpc("tools/call", {
          name: "get_import_status",
          arguments: { importId: completedId },
        }),
      );
      expect(completed.structuredContent).toMatchObject({
        status: "completed",
        finished: true,
        rowsDone: 1,
        rowsFailed: 0,
        failureCount: 0,
        failuresTruncated: false,
      });
      expect(completed.content?.[0]?.text).toContain("completed (finished)");

      const refused = toolResult(
        await client.rpc("tools/call", {
          name: "get_import_status",
          arguments: { importId: refusedId },
        }),
      );
      expect(refused.structuredContent).toMatchObject({
        status: "refused",
        finished: true,
        refusedReason:
          "The user who started the import is no longer a member of this company.",
      });
      expect(refused.content?.[0]?.text).toContain("Refused:");

      const otherUser = toolResult(
        await client.rpc("tools/call", {
          name: "get_import_status",
          arguments: { importId: otherUserId },
        }),
      );
      expect(otherUser.isError).toBe(true);
      expect(otherUser.content?.[0]?.text).toMatch(
        /started by you in this company/,
      );

      const forbiddenInput = toolResult(
        await client.rpc("tools/call", {
          name: "get_import_status",
          arguments: { importId: withErrorsId, orgId: "org-status-b" },
        }),
      );
      expect(forbiddenInput.isError).toBe(true);
    } finally {
      await client.close();
    }
  }, 120_000);
});
