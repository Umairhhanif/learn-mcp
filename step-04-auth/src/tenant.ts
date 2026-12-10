import { env } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./db/schema";

const db = drizzle(env.AUTH_DB, { schema });

// Who this request acts for: a user, the company they chose when they
// connected, and their current role in that company.
export type Tenant = {
  userId: string;
  orgId: string;
  role: string;
};

// Membership and role are read from D1 on every request, never trusted from
// the token, so removing or demoting a member takes effect on their next call.
export async function resolveTenant(
  orgId: string,
  userId: string,
): Promise<Tenant | null> {
  const [member] = await db
    .select({ role: schema.member.role })
    .from(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, orgId),
        eq(schema.member.userId, userId),
      ),
    )
    .limit(1);
  return member ? { userId, orgId, role: member.role } : null;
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

// Every note key starts with the company and owner, so one user's notes are
// unreachable from another user's prefix, even with a guessed note ID.
export function notePrefix(tenant: Tenant): string {
  return `org:${tenant.orgId}:user:${tenant.userId}:note:`;
}

export const noteKey = (tenant: Tenant, id: string) => `${notePrefix(tenant)}${id}`;

export const noteUri = (id: string) => `note://${id}`;
