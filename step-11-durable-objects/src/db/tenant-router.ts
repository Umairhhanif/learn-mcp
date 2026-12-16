import { env } from "cloudflare:workers";
import { databaseUrl, withClient } from "./pg";
import type { TenantTier } from "../tenant";

// Which database one company's business data lives in, and how it was chosen.
export type TenantDatabase = {
  tier: TenantTier;
  binding: string;
  connectionString: string;
};

type HyperdriveBinding = { connectionString?: string };

// The tenants catalog is the source of truth, and it is always read from the
// shared database: an enterprise company's own database is found through it.
// A company with no row is on the shared tables.
async function readCatalog(
  orgId: string,
  shared: string,
): Promise<{ tier: string; database_binding: string } | undefined> {
  return withClient(async (client) => {
    await client.query("BEGIN");
    try {
      // The catalog carries the company and is protected like any business
      // table, so the row is only visible inside this company's context.
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        orgId,
      ]);
      const { rows } = await client.query<{
        tier: string;
        database_binding: string;
      }>("SELECT tier, database_binding FROM tenants WHERE org_id = $1", [
        orgId,
      ]);
      await client.query("COMMIT");
      return rows[0];
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }, shared);
}

function bindingConnectionString(
  binding: string,
  shared: string,
  bindings?: Record<string, string>,
): string {
  if (binding === "HYPERDRIVE") return shared;
  if (bindings && binding in bindings) return bindings[binding]!;
  const value = (
    env as unknown as Record<string, HyperdriveBinding | undefined>
  )[binding];
  if (!value?.connectionString) {
    throw new Error(
      `The tenants table names a database binding this Worker does not have: ${binding}`,
    );
  }
  return value.connectionString;
}

// The one place a tenant becomes a database connection. Tools call forTenant
// with their company and never see the tier, the binding or this function.
export async function tenantDatabase(
  orgId: string,
  options: {
    sharedConnectionString?: string;
    bindings?: Record<string, string>;
  } = {},
): Promise<TenantDatabase> {
  const shared = options.sharedConnectionString ?? databaseUrl();
  const row = await readCatalog(orgId, shared);

  if (!row || row.tier !== "enterprise") {
    return { tier: "shared", binding: "HYPERDRIVE", connectionString: shared };
  }
  if (row.database_binding === "HYPERDRIVE") {
    throw new Error(
      "An enterprise company is still pointed at the shared database; fix its tenants row",
    );
  }
  return {
    tier: "enterprise",
    binding: row.database_binding,
    connectionString: bindingConnectionString(
      row.database_binding,
      shared,
      options.bindings,
    ),
  };
}
