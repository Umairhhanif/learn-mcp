import { env } from "cloudflare:workers";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { auth } from "./auth";
import * as schema from "./db/schema";
import type { Tenant } from "./tenant";

const db = drizzle(env.AUTH_DB, { schema });

const INVITATION_DAYS = 7;

export type Invitation = typeof schema.invitation.$inferSelect;

// A tool error the model can act on, like OrderInputError in the sales tools.
export class MembershipError extends Error {}

export async function memberByEmail(
  orgId: string,
  email: string,
): Promise<{ userId: string; email: string; role: string; memberId: string } | null> {
  const [row] = await db
    .select({
      userId: schema.user.id,
      email: schema.user.email,
      role: schema.member.role,
      memberId: schema.member.id,
    })
    .from(schema.member)
    .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
    .where(
      and(
        eq(schema.member.organizationId, orgId),
        eq(schema.user.email, email.trim().toLowerCase()),
      ),
    )
    .limit(1);
  return row ?? null;
}

// Record an invitation for a company. The connector has no browser session,
// so it writes through Better Auth's database adapter directly, after the tool
// has checked the caller's admin role. No email is sent: the returned link is
// the only way to accept it.
export async function inviteMember(
  tenant: Tenant,
  email: string,
  role: "member" | "admin",
): Promise<Invitation> {
  const normalized = email.trim().toLowerCase();
  if (await memberByEmail(tenant.orgId, normalized)) {
    throw new MembershipError(`${normalized} is already a member of your company.`);
  }
  const [pending] = await db
    .select({ id: schema.invitation.id })
    .from(schema.invitation)
    .where(
      and(
        eq(schema.invitation.organizationId, tenant.orgId),
        eq(schema.invitation.email, normalized),
        eq(schema.invitation.status, "pending"),
      ),
    )
    .limit(1);
  if (pending) {
    throw new MembershipError(
      `${normalized} already has a pending invitation for your company.`,
    );
  }

  const context = await auth.$context;
  return (await context.adapter.create({
    model: "invitation",
    data: {
      id: crypto.randomUUID(),
      organizationId: tenant.orgId,
      email: normalized,
      role,
      status: "pending",
      expiresAt: new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000),
      inviterId: tenant.userId,
    },
  })) as Invitation;
}

// Remove a member from a company. The next request from that person fails in
// resolveTenant, because membership is re-read from the database every time.
export async function removeMember(
  tenant: Tenant,
  email: string,
): Promise<{ userId: string; email: string }> {
  const member = await memberByEmail(tenant.orgId, email);
  if (!member) {
    throw new MembershipError("That person is not a member of your company.");
  }
  if (member.userId === tenant.userId) {
    throw new MembershipError("You cannot remove yourself from the company.");
  }
  if (member.role === "owner") {
    const owners = await db
      .select({ id: schema.member.id })
      .from(schema.member)
      .where(
        and(
          eq(schema.member.organizationId, tenant.orgId),
          eq(schema.member.role, "owner"),
        ),
      );
    if (owners.length <= 1) {
      throw new MembershipError("You cannot remove the company's last owner.");
    }
  }

  const context = await auth.$context;
  await context.adapter.delete({
    model: "member",
    where: [{ field: "id", value: member.memberId }],
  });
  return { userId: member.userId, email: member.email };
}

export async function invitationById(id: string): Promise<{
  invitation: Invitation;
  companyName: string;
} | null> {
  const [row] = await db
    .select({ invitation: schema.invitation, companyName: schema.organization.name })
    .from(schema.invitation)
    .innerJoin(
      schema.organization,
      eq(schema.organization.id, schema.invitation.organizationId),
    )
    .where(eq(schema.invitation.id, id))
    .limit(1);
  return row ?? null;
}

// Accept an invitation only for the signed-in user it names, with a verified
// email. There is no email delivery, so this check is the whole guarantee that
// someone else cannot take an invitation that was shared by mistake.
export async function acceptInvitation(input: {
  invitationId: string;
  userId: string;
  email: string;
  emailVerified: boolean;
}): Promise<Invitation> {
  const found = await invitationById(input.invitationId);
  if (!found) throw new MembershipError("That invitation does not exist.");
  const { invitation } = found;
  if (invitation.status !== "pending") {
    throw new MembershipError(`That invitation is already ${invitation.status}.`);
  }
  if (invitation.expiresAt.getTime() < Date.now()) {
    throw new MembershipError("That invitation has expired; ask an admin for a new one.");
  }
  if (!input.emailVerified) {
    throw new MembershipError("Verify your email address before accepting.");
  }
  if (input.email.trim().toLowerCase() !== invitation.email.toLowerCase()) {
    throw new MembershipError(
      "This invitation is for a different email address. Sign in with that address to accept it.",
    );
  }

  const context = await auth.$context;
  const existing = await memberByEmail(invitation.organizationId, invitation.email);
  if (!existing) {
    await context.adapter.create({
      model: "member",
      data: {
        id: crypto.randomUUID(),
        organizationId: invitation.organizationId,
        userId: input.userId,
        role: invitation.role ?? "member",
        createdAt: new Date(),
      },
    });
  }
  return (await context.adapter.update({
    model: "invitation",
    where: [{ field: "id", value: invitation.id }],
    update: { status: "accepted" },
  })) as Invitation;
}
