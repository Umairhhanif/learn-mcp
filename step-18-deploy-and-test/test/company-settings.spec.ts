import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getCompanySettings,
  updateCompanySettings,
} from "../src/company-settings";
import { createTestDatabase, type TestDatabase } from "./helpers/test-db";

// Settings live in Neon (a scratch database here) and are cached in the
// Worker's KV namespace, so these need both.
const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  (env as Env & { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL;
const describeDb = testDatabaseUrl ? describe : describe.skip;

describeDb("company settings", () => {
  let db: TestDatabase;
  let previousDatabaseUrl: string | undefined;

  const tenantA = {
    orgId: "org-settings-a",
    userId: "user-a",
    role: "admin",
    tier: "shared" as const,
  };
  const tenantB = { ...tenantA, orgId: "org-settings-b" };

  beforeAll(async () => {
    db = await createTestDatabase();
    previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = db.connectionString;
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined)
      Reflect.deleteProperty(process.env, "DATABASE_URL");
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (db) await db.drop();
  });

  it("returns the defaults and caches them under the company's key", async () => {
    const settings = await getCompanySettings(tenantA);
    expect(settings).toEqual({
      currency: "USD",
      fiscalYearStart: 1,
      salesThreshold: 0,
      monthlySalesThreshold: 0,
      salesTargets: "",
      productTerms: "",
      signOffSteps: "",
    });
    expect(
      await env.COMPANY_SETTINGS.get("org:org-settings-a:settings"),
    ).not.toBeNull();
  });

  it("keeps each company's cache apart", async () => {
    await env.COMPANY_SETTINGS.put(
      "org:org-settings-b:settings",
      JSON.stringify({
        currency: "PKR",
        fiscalYearStart: 7,
        salesThreshold: 100,
        monthlySalesThreshold: 20000,
        salesTargets: "B target",
        productTerms: "B terms",
        signOffSteps: "B signs",
      }),
    );
    expect((await getCompanySettings(tenantB)).currency).toBe("PKR");
    expect((await getCompanySettings(tenantA)).currency).toBe("USD");
  });

  it("saves an update and clears only that company's cache", async () => {
    const updated = await updateCompanySettings(tenantA, {
      currency: "EUR",
      salesThreshold: 5000,
    });
    expect(updated).toEqual({
      currency: "EUR",
      fiscalYearStart: 1,
      salesThreshold: 5000,
      monthlySalesThreshold: 0,
      salesTargets: "",
      productTerms: "",
      signOffSteps: "",
    });
    expect(
      await env.COMPANY_SETTINGS.get("org:org-settings-a:settings"),
    ).toBeNull();
    expect(
      await env.COMPANY_SETTINGS.get("org:org-settings-b:settings"),
    ).not.toBeNull();
    expect(await getCompanySettings(tenantA)).toEqual(updated);
  });

  it("keeps the other fields when an update is partial", async () => {
    const updated = await updateCompanySettings(tenantA, {
      fiscalYearStart: 4,
      monthlySalesThreshold: 25000,
    });
    expect(updated).toEqual({
      currency: "EUR",
      fiscalYearStart: 4,
      salesThreshold: 5000,
      monthlySalesThreshold: 25000,
      salesTargets: "",
      productTerms: "",
      signOffSteps: "",
    });
  });
});
