import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/tenant-db";
import { tenantDatabase } from "../src/db/tenant-router";
import { createTestDatabase, setTenant, type TestDatabase } from "./helpers/test-db";

// Routing is decided by the tenants catalog, which lives in the shared
// database. These tests use a scratch database and a fake enterprise binding,
// so they prove the choice without a real second Neon database.
const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  (env as Env & { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL;
const describeDb = testDatabaseUrl ? describe : describe.skip;

const bindings = {
  HYPERDRIVE_ENTERPRISE: "postgresql://enterprise.example/neondb",
};

describeDb("tenant router", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
    await setTenant(db.client, "org-enterprise");
    await db.client.query(
      `INSERT INTO tenants (org_id, tier, database_binding)
       VALUES ('org-enterprise', 'enterprise', 'HYPERDRIVE_ENTERPRISE')`,
    );
    await setTenant(db.client, "org-misconfigured");
    await db.client.query(
      `INSERT INTO tenants (org_id, tier, database_binding)
       VALUES ('org-misconfigured', 'enterprise', 'HYPERDRIVE')`,
    );
  });

  afterAll(async () => {
    if (db) await db.drop();
  });

  it("routes a company with no catalog row to the shared database", async () => {
    const target = await tenantDatabase("org-shared", {
      sharedConnectionString: db.connectionString,
      bindings,
    });
    expect(target).toEqual({
      tier: "shared",
      binding: "HYPERDRIVE",
      connectionString: db.connectionString,
    });
  });

  it("routes an enterprise company to its own database binding", async () => {
    const target = await tenantDatabase("org-enterprise", {
      sharedConnectionString: db.connectionString,
      bindings,
    });
    expect(target.tier).toBe("enterprise");
    expect(target.binding).toBe("HYPERDRIVE_ENTERPRISE");
    expect(target.connectionString).toBe(bindings.HYPERDRIVE_ENTERPRISE);
  });

  it("refuses an enterprise row still pointed at the shared database", async () => {
    await expect(
      tenantDatabase("org-misconfigured", {
        sharedConnectionString: db.connectionString,
        bindings,
      }),
    ).rejects.toThrow(/shared database/);
  });

  it("hides another company's routing row", async () => {
    const rows = await forTenant(
      "org-shared",
      async (client) => {
        await client.query("SET LOCAL ROLE sales_connector");
        return (
          await client.query<{ org_id: string }>(
            "SELECT org_id FROM tenants ORDER BY org_id",
          )
        ).rows;
      },
      db.connectionString,
    );
    // org-shared has no row of its own, and the enterprise row stays invisible.
    expect(rows).toEqual([]);
  });

  it("gives a tool the same database whatever the tier", async () => {
    // forTenant takes only the company; the tier never reaches the caller.
    const orgId = await forTenant(
      "org-shared",
      async (client) => {
        const { rows } = await client.query<{ org_id: string }>(
          "SELECT current_setting('app.tenant_id', true) AS org_id",
        );
        return rows[0]?.org_id;
      },
      db.connectionString,
    );
    expect(orgId).toBe("org-shared");
  });
});
