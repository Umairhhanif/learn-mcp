import { env } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./db/schema";

const db = drizzle(env.AUTH_DB, { schema });

// How a company's data is kept apart. Every company starts on the shared
// tables; an enterprise contract moves one to its own database (step 7's
// tenant router reads this when one exists).
export type TenantTier = "shared" | "enterprise";

// Who this request acts for: a user, the company they chose when they
// connected, their current role in that company, and how its data is kept.
export type Tenant = {
  userId: string;
  orgId: string;
  role: string;
  tier: TenantTier;
};

// The tier recorded on the company, for the request context. It is a label,
// not the routing decision: the tenants catalog in Neon is the source of
// truth, and src/db/tenant-router.ts reads it to choose the database.
function tierFromMetadata(metadata: string | null): TenantTier {
  if (!metadata) return "shared";
  try {
    const parsed = JSON.parse(metadata) as { tier?: unknown };
    return parsed.tier === "enterprise" ? "enterprise" : "shared";
  } catch {
    return "shared";
  }
}

// Membership and role are read from D1 on every request, never trusted from
// the token, so removing or demoting a member takes effect on their next call.
export async function resolveTenant(
  orgId: string,
  userId: string,
): Promise<Tenant | null> {
  const [member] = await db
    .select({
      role: schema.member.role,
      metadata: schema.organization.metadata,
    })
    .from(schema.member)
    .innerJoin(
      schema.organization,
      eq(schema.organization.id, schema.member.organizationId),
    )
    .where(
      and(
        eq(schema.member.organizationId, orgId),
        eq(schema.member.userId, userId),
      ),
    )
    .limit(1);
  return member
    ? {
        userId,
        orgId,
        role: member.role,
        tier: tierFromMetadata(member.metadata),
      }
    : null;
}

// The tenant is put on AuthInfo.extra by the request wrapper in index.ts.
// Tools read it here and never take a company or user ID from their input.
export function tenantFrom(authInfo: AuthInfo | undefined): Tenant {
  const tenant = authInfo?.extra?.tenant as Tenant | undefined;
  if (!tenant) throw new Error("No tenant on this request");
  return tenant;
}

// Better Auth's organization plugin gives a company's creator the owner role.
// For this step's admin-only tools, owner and admin both count as admin.
export function isCompanyAdmin(tenant: Tenant): boolean {
  return tenant.role === "admin" || tenant.role === "owner";
}

// Every name that leaves the request carries the company, so two companies can
// never share a KV entry. Parts may not be empty or contain ":", which keeps
// "a:b" + "c" apart from "a" + "b:c".
const KEY_PART = /^[A-Za-z0-9._-]+$/;

export function tenantKey(
  tenant: Pick<Tenant, "orgId">,
  ...parts: string[]
): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part");
  for (const part of parts) {
    if (!KEY_PART.test(part)) {
      throw new Error(`tenantKey part is not safe for a key: "${part}"`);
    }
  }
  return ["org", tenant.orgId, ...parts].join(":");
}

// One Durable Object per person in a company, named from the verified token.
export function tenantObjectName(
  tenant: Pick<Tenant, "orgId" | "userId">,
): string {
  return ["org", tenant.orgId, "user", tenant.userId].join(":");
}

// One Durable Object per company, named from the verified company ID alone.
// Used for company-wide state such as event subscriptions and the last
// monthly threshold announced, where finding every member's copy would be
// extra work and a single place to fan out is simpler.
export function companyObjectName(tenant: Pick<Tenant, "orgId">): string {
  return ["org", tenant.orgId].join(":");
}

// The company and user every background job carries, plus the request that
// started it. A handler re-checks membership and role before acting.
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

export function tenantEnvelope(
  tenant: Pick<Tenant, "orgId" | "userId">,
  requestId: string,
): TenantEnvelope {
  if (!requestId.trim()) throw new Error("tenantEnvelope needs a requestId");
  return { orgId: tenant.orgId, userId: tenant.userId, requestId };
}

// The companies a user belongs to, for the sign-in and consent pages.
export async function listCompanies(
  userId: string,
): Promise<Array<{ id: string; name: string; role: string }>> {
  return db
    .select({
      id: schema.organization.id,
      name: schema.organization.name,
      role: schema.member.role,
    })
    .from(schema.member)
    .innerJoin(
      schema.organization,
      eq(schema.organization.id, schema.member.organizationId),
    )
    .where(eq(schema.member.userId, userId));
}

// The members of one company. Only an admin may ask for this; the caller
// checks that before calling.
export async function listCompanyMembers(orgId: string) {
  return db
    .select({
      id: schema.user.id,
      name: schema.user.name,
      email: schema.user.email,
      role: schema.member.role,
    })
    .from(schema.member)
    .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
    .where(eq(schema.member.organizationId, orgId));
}
