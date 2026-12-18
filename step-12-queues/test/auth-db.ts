import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "../src/db/schema";

// Shared D1 helpers for the tests. Each test file runs in its own isolated
// storage, so every file that needs the auth tables calls migrate() first.

export const db = drizzle(env.AUTH_DB, { schema });

export async function migrate(): Promise<void> {
  await applyD1Migrations(
    env.AUTH_DB,
    (env as Env & { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] })
      .TEST_MIGRATIONS,
  );
}

// A company with one member, enough to test tenancy without a sign-in flow.
export async function seedCompany(
  orgId: string,
  userId: string,
  role: string,
  metadata: Record<string, unknown> | null = null,
): Promise<void> {
  const now = new Date();
  await db
    .insert(schema.organization)
    .values({
      id: orgId,
      name: `Company ${orgId}`,
      slug: orgId,
      metadata: metadata ? JSON.stringify(metadata) : null,
      createdAt: now,
    })
    .onConflictDoNothing();
  await db
    .insert(schema.user)
    .values({
      id: userId,
      name: `User ${userId}`,
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing();
  await db
    .insert(schema.member)
    .values({
      id: `${orgId}-${userId}`,
      organizationId: orgId,
      userId,
      role,
      createdAt: now,
    })
    .onConflictDoNothing();
}
