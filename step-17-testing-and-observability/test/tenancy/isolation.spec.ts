import { env } from "cloudflare:workers";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../../src/index";
import { tenantDatabase } from "../../src/db/tenant-router";
import { forTenant } from "../../src/db/tenant-db";
import { listOrders } from "../../src/db/sales";
import { listCompanies, resolveTenant, tenantKey } from "../../src/tenant";
import * as schema from "../../src/db/schema";
import { connectInMemory } from "../mcp-client";
import {
  createTestDatabase,
  setTenant,
  type TestDatabase,
} from "../helpers/test-db";
import { db as authDb, migrate, seedCompany } from "../auth-db";

// The cross-tenant suite (book lesson 19.12): two companies, one on the shared
// database and one on a dedicated database. Every test acts as company A and
// tries to reach company B; every attempt must fail.
const companyA = {
  userId: "user-a",
  orgId: "org-a",
  role: "admin",
  tier: "shared" as const,
};
const companyB = {
  userId: "user-b",
  orgId: "org-b",
  role: "admin",
  tier: "enterprise" as const,
};

const A_SETTINGS = {
  currency: "PKR",
  fiscalYearStart: 7,
  salesThreshold: 10,
  monthlySalesThreshold: 0,
};
const B_SETTINGS = {
  currency: "BHD",
  fiscalYearStart: 12,
  salesThreshold: 999999,
  monthlySalesThreshold: 500000,
};

let shared: TestDatabase;
let dedicated: TestDatabase;
let previousDatabaseUrl: string | undefined;

async function seedSales(
  db: TestDatabase,
  orgId: string,
  customerId: string,
  customerName: string,
  price: string,
  orderId: string,
): Promise<void> {
  await setTenant(db.client, orgId);
  await db.client.query(
    `INSERT INTO customers
       (org_id, customer_id, customer_name, customer_email, customer_city)
     VALUES ($1, $2, $3, 'amina@example.com', 'Karachi')`,
    [orgId, customerId, customerName],
  );
  await db.client.query(
    `INSERT INTO categories (org_id, category_id, category_name)
     VALUES ($1, 'category-1', 'Beverages')`,
    [orgId],
  );
  await db.client.query(
    `INSERT INTO products
       (org_id, product_id, product_name, category_id, unit_price)
     VALUES ($1, 'product-1', 'Coffee', 'category-1', $2::numeric)`,
    [orgId, price],
  );
  await db.client.query(
    `INSERT INTO orders (org_id, order_id, customer_id, order_date)
     VALUES ($1, $2, $3, '2025-01-05'::date)`,
    [orgId, orderId, customerId],
  );
  await db.client.query(
    `INSERT INTO order_items
       (org_id, order_id, product_id, quantity, unit_price)
     VALUES ($1, $2, 'product-1', 1, $3::numeric)`,
    [orgId, orderId, price],
  );
}

beforeAll(async () => {
  await migrate();
  await seedCompany("org-a", "user-a", "admin");
  await seedCompany("org-b", "user-b", "admin");

  shared = await createTestDatabase();
  dedicated = await createTestDatabase();
  await seedSales(shared, "org-a", "a-customer", "Company A customer", "1.00", "a-order-1");
  await seedSales(dedicated, "org-b", "b-customer", "Company B customer", "999.00", "b-order-1");

  // A stray row for B in the shared database proves row-level security alone
  // hides it from A, even if data ever ended up in the wrong place.
  await setTenant(shared.client, "org-b");
  await shared.client.query(
    `INSERT INTO customers
       (org_id, customer_id, customer_name, customer_email, customer_city)
     VALUES ('org-b', 'b-stray', 'Company B stray customer', 'stray@example.com', 'Lahore')`,
  );
  // A stray B event in the shared outbox proves list_recent_events and
  // events/poll cannot read another company's events even if one landed there.
  await shared.client.query(
    `INSERT INTO event_outbox
       (org_id, event_id, event_name, payload, tenant_user_id, request_id)
     VALUES ('org-b', 'order.created:b-order-stray', 'order.created', $1::jsonb, 'user-b', 'req-b')`,
    [
      JSON.stringify({
        orderId: "b-order-stray",
        orderDate: "2025-01-05",
        customerName: "Company B stray customer",
        total: 999,
        currency: "PKR",
      }),
    ],
  );
  // The catalog says B is on its own database.
  await shared.client.query(
    `INSERT INTO tenants (org_id, tier, database_binding)
     VALUES ('org-b', 'enterprise', 'HYPERDRIVE_ENTERPRISE')`,
  );

  previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = shared.connectionString;

  await env.COMPANY_SETTINGS.put(
    tenantKey(companyA, "settings"),
    JSON.stringify(A_SETTINGS),
  );
  await env.COMPANY_SETTINGS.put(
    tenantKey(companyB, "settings"),
    JSON.stringify(B_SETTINGS),
  );
});

afterAll(async () => {
  if (previousDatabaseUrl === undefined)
    Reflect.deleteProperty(process.env, "DATABASE_URL");
  else process.env.DATABASE_URL = previousDatabaseUrl;
  if (shared) await shared.drop();
  if (dedicated) await dedicated.drop();
});

describe("cross-tenant isolation", () => {
  it("routes each company to its own database", async () => {
    const bindings = { HYPERDRIVE_ENTERPRISE: dedicated.connectionString };
    const a = await tenantDatabase("org-a", {
      sharedConnectionString: shared.connectionString,
      bindings,
    });
    expect(a.tier).toBe("shared");
    expect(a.connectionString).toBe(shared.connectionString);

    const b = await tenantDatabase("org-b", {
      sharedConnectionString: shared.connectionString,
      bindings,
    });
    expect(b.tier).toBe("enterprise");
    expect(b.binding).toBe("HYPERDRIVE_ENTERPRISE");
    expect(b.connectionString).toBe(dedicated.connectionString);
  });

  it("keeps B's data out of every A tool", async () => {
    const client = await connectInMemory(createServer(companyA));
    try {
      const calls: Array<[string, Record<string, unknown>]> = [
        ["list_orders", {}],
        ["list_orders", { customerId: "b-customer" }],
        ["answer_business_question", { question: "best_customers" }],
        ["get_sales_summary", { groupBy: "customer" }],
        ["compare_designs", { question: "sales_by_city" }],
        ["describe_schema", {}],
        ["list_company_members", {}],
        ["get_company_settings", {}],
        ["list_my_companies", {}],
        ["list_recent_events", {}],
        ["list_recent_events", { eventName: "order.created" }],
        [
          "create_order",
          {
            customerId: "b-customer",
            orderDate: "2025-02-01",
            items: [{ productId: "product-1", quantity: 1 }],
          },
        ],
        ["remove_member", { email: "user-b@example.com" }],
      ];
      for (const [name, args] of calls) {
        const reply = await client.rpc("tools/call", {
          name,
          arguments: args,
        });
        const text = JSON.stringify(reply);
        expect(text, `${name} must not show B's data`).not.toContain(
          "Company B customer",
        );
        expect(text, `${name} must not show B's data`).not.toContain(
          "Company B stray customer",
        );
        expect(text, `${name} must not show B's settings`).not.toContain("BHD");
        if (name === "create_order") {
          const result = (reply.result ?? {}) as { isError?: boolean };
          expect(result.isError, `${name} must fail for B's data`).toBe(true);
        }
        if (name === "remove_member") {
          // remove_member pauses for confirmation first; send the sealed token
          // back with the word and a B member must still not be removed.
          const pending = (
            reply.result as {
              structuredContent?: {
                confirmationToken?: string;
                confirmationWord?: string;
              };
            }
          ).structuredContent;
          expect(pending?.confirmationToken).toMatch(/^v1\./);
          const confirmed = await client.rpc("tools/call", {
            name,
            arguments: {
              ...args,
              confirmationToken: pending?.confirmationToken,
              confirmationWord: pending?.confirmationWord,
            },
          });
          const confirmedText = JSON.stringify(confirmed);
          expect(confirmedText).not.toContain("Company B customer");
          expect(confirmedText).not.toContain("Company B stray customer");
          expect(confirmedText).not.toContain("BHD");
          const result = (confirmed.result ?? {}) as { isError?: boolean };
          expect(result.isError, `${name} must fail for B's data`).toBe(true);
        }
      }
    } finally {
      await client.close();
    }
  }, 120_000);

  it("writes settings and invitations only for its own company", async () => {
    const client = await connectInMemory(createServer(companyA));
    try {
      // Destructive tools pause for confirmation first (two-call fallback in
      // memory): a summary and a sealed token, then the token and word back.
      const update = await client.rpc("tools/call", {
        name: "update_company_settings",
        arguments: { currency: "EUR" },
      });
      const pending = (
        update.result as {
          structuredContent?: {
            confirmationToken?: string;
            confirmationWord?: string;
          };
        }
      ).structuredContent;
      expect(pending?.confirmationToken).toMatch(/^v1\./);
      // Nothing changed while the gate waited for the confirmation.
      expect(await env.COMPANY_SETTINGS.get(tenantKey(companyA, "settings"))).not.toBeNull();

      const confirmed = await client.rpc("tools/call", {
        name: "update_company_settings",
        arguments: {
          currency: "EUR",
          confirmationToken: pending?.confirmationToken,
          confirmationWord: pending?.confirmationWord,
        },
      });
      const saved = (confirmed.result ?? {}) as {
        structuredContent?: { currency?: string };
      };
      expect(saved.structuredContent?.currency).toBe("EUR");

      // A's cached copy is cleared, B's is untouched.
      expect(await env.COMPANY_SETTINGS.get(tenantKey(companyA, "settings"))).toBeNull();
      expect(
        JSON.parse(
          (await env.COMPANY_SETTINGS.get(tenantKey(companyB, "settings"))) ?? "null",
        ),
      ).toEqual(B_SETTINGS);

      await client.rpc("tools/call", {
        name: "invite_member",
        arguments: { email: "new@example.com", role: "member" },
      });
      const [invitation] = await authDb
        .select()
        .from(schema.invitation)
        .where(eq(schema.invitation.email, "new@example.com"));
      expect(invitation?.organizationId).toBe("org-a");
    } finally {
      await client.close();
    }
  });

  it("still blocks B when a query loses its WHERE clause", async () => {
    // No org filter in this SELECT: row-level security is the only guard.
    const rows = await forTenant(
      "org-a",
      async (client) => {
        await client.query("SET LOCAL ROLE sales_connector");
        return (
          await client.query<{ org_id: string; customer_name: string }>(
            "SELECT org_id, customer_name FROM customers ORDER BY org_id",
          )
        ).rows;
      },
      shared.connectionString,
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.org_id === "org-a")).toBe(true);
    expect(rows.map((row) => row.customer_name)).not.toContain(
      "Company B stray customer",
    );
  });

  it("keeps the dedicated company's data in its own database", async () => {
    const orders = await listOrders("org-b", {}, dedicated.connectionString);
    const text = JSON.stringify(orders);
    expect(text).toContain("Company B customer");
    expect(text).not.toContain("Company A customer");
  });

  it("exposes no resource or prompt that could reach another company", async () => {
    const client = await connectInMemory(createServer(companyA));
    try {
      const resources = await client.rpc("resources/list");
      const listed = (resources.result as
        | { resources?: Array<{ uri: string }> }
        | undefined)?.resources ?? [];
      // The resources this server offers are the static widget screens and
      // the skill documents' static metadata. None takes a tenant as input,
      // and each read builds from the signed-in company only.
      expect(listed.length).toBeGreaterThan(0);
      expect(
        listed.every(
          (resource) =>
            resource.uri.startsWith("ui://widgets/") ||
            resource.uri.startsWith("skill://"),
        ),
      ).toBe(true);
      for (const resource of listed) {
        const read = await client.rpc("resources/read", {
          uri: resource.uri,
        });
        expect(JSON.stringify(read)).not.toContain("Company B");
      }
      const prompts = await client.rpc("prompts/list");
      expect(
        (prompts.result as { prompts?: unknown[] } | undefined)?.prompts ?? [],
      ).toEqual([]);
      // A guessed note or resource URI gets no content.
      const read = await client.rpc("resources/read", {
        uri: "note://org-b/secret",
      });
      expect(read.result ?? read.error).toBeTruthy();
      expect(JSON.stringify(read)).not.toContain("Company B");
    } finally {
      await client.close();
    }
  });

  it("never shares a KV entry between companies", async () => {
    expect(tenantKey(companyA, "settings")).toBe("org:org-a:settings");
    expect(tenantKey(companyA, "settings")).not.toBe(
      tenantKey(companyB, "settings"),
    );
    const client = await connectInMemory(createServer(companyA));
    try {
      const reply = await client.rpc("tools/call", {
        name: "get_company_settings",
        arguments: {},
      });
      const result = (reply.result ?? {}) as {
        structuredContent?: Record<string, unknown>;
      };
      // Whichever value A currently has, it is A's own, never B's.
      expect(result.structuredContent).toBeDefined();
      expect(result.structuredContent).not.toEqual(B_SETTINGS);
      expect(result.structuredContent?.currency).not.toBe("BHD");
    } finally {
      await client.close();
    }
  });

  it("exposes no tool input that names a company or user", async () => {
    const client = await connectInMemory(createServer(companyA));
    try {
      const listed = await client.rpc("tools/list");
      const tools = (listed.result?.tools ?? []) as Array<{
        name: string;
        inputSchema?: unknown;
      }>;
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(
          JSON.stringify(tool.inputSchema ?? {}),
          `${tool.name} must not take a company or user id`,
        ).not.toMatch(/"(orgId|org_id|userId|user_id)"\s*:/);
      }
    } finally {
      await client.close();
    }
  });

  it("refuses a company the user does not belong to", async () => {
    expect(await resolveTenant("org-b", "user-a")).toBeNull();
    expect((await listCompanies("user-a")).map((company) => company.id)).toEqual([
      "org-a",
    ]);
  });

  it("drops an admin's rights on the next call after demotion", async () => {
    await authDb
      .update(schema.member)
      .set({ role: "member" })
      .where(
        and(
          eq(schema.member.organizationId, "org-a"),
          eq(schema.member.userId, "user-a"),
        ),
      );
    // The token is unchanged; the per-request role read is the gate.
    const demoted = await resolveTenant("org-a", "user-a");
    expect(demoted?.role).toBe("member");

    const client = await connectInMemory(createServer(demoted!));
    try {
      const reply = await client.rpc("tools/call", {
        name: "update_company_settings",
        arguments: { currency: "EUR" },
      });
      const result = (reply.result ?? {}) as { isError?: boolean };
      expect(result.isError, "a demoted admin must lose the admin tool").toBe(true);
    } finally {
      await client.close();
    }
  });

  it("loses access on the next call after removal", async () => {
    await authDb
      .delete(schema.member)
      .where(
        and(
          eq(schema.member.organizationId, "org-a"),
          eq(schema.member.userId, "user-a"),
        ),
      );
    // The token is unchanged; the per-request membership check is the gate.
    expect(await resolveTenant("org-a", "user-a")).toBeNull();
  });
});
