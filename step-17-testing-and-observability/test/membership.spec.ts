import { beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/index";
import {
  acceptInvitation,
  inviteMember,
  MembershipError,
  removeMember,
} from "../src/membership";
import { resolveTenant } from "../src/tenant";
import * as schema from "../src/db/schema";
import { connectInMemory } from "./mcp-client";
import { db, migrate, seedCompany } from "./auth-db";

beforeAll(async () => {
  await migrate();
  await seedCompany("org-a", "user-admin", "admin");
  await seedCompany("org-a", "user-member", "member");
  const now = new Date();
  for (const [id, email, emailVerified] of [
    ["invitee", "invitee@example.com", true],
    ["unverified", "unverified@example.com", false],
  ] as const) {
    await db.insert(schema.user).values({
      id,
      name: id,
      email,
      emailVerified,
      createdAt: now,
      updatedAt: now,
    });
  }
});

const admin = {
  userId: "user-admin",
  orgId: "org-a",
  role: "admin",
  tier: "shared" as const,
};

describe("membership tools", () => {
  it("invites, then accepts only for the invited verified email", async () => {
    const invitation = await inviteMember(admin, "Invitee@Example.com", "member");
    expect(invitation.email).toBe("invitee@example.com");
    expect(invitation.status).toBe("pending");

    await expect(
      acceptInvitation({
        invitationId: invitation.id,
        userId: "unverified",
        email: "unverified@example.com",
        emailVerified: false,
      }),
    ).rejects.toThrow(/Verify your email/);

    await expect(
      acceptInvitation({
        invitationId: invitation.id,
        userId: "user-member",
        email: "user-member@example.com",
        emailVerified: true,
      }),
    ).rejects.toThrow(/different email address/);

    const accepted = await acceptInvitation({
      invitationId: invitation.id,
      userId: "invitee",
      email: "invitee@example.com",
      emailVerified: true,
    });
    expect(accepted.status).toBe("accepted");
    expect((await resolveTenant("org-a", "invitee"))?.role).toBe("member");
  });

  it("refuses a second invitation for an existing member", async () => {
    await expect(
      inviteMember(admin, "invitee@example.com", "admin"),
    ).rejects.toBeInstanceOf(MembershipError);
  });

  it("removes a member, and their next call finds no membership", async () => {
    await removeMember(admin, "invitee@example.com");
    expect(await resolveTenant("org-a", "invitee")).toBeNull();
  });

  it("refuses members the admin-only tools", async () => {
    const client = await connectInMemory(
      createServer({
        userId: "user-member",
        orgId: "org-a",
        role: "member",
        tier: "shared",
      }),
    );
    try {
      for (const [name, args] of [
        ["invite_member", { email: "someone@example.com" }],
        ["remove_member", { email: "user-admin@example.com" }],
        ["update_company_settings", { currency: "EUR" }],
      ] as const) {
        const reply = await client.rpc("tools/call", {
          name,
          arguments: args,
        });
        const result = (reply.result ?? {}) as { isError?: boolean };
        expect(result.isError, `${name} must refuse a member`).toBe(true);
      }
      // remove_member and update_company_settings now pause for a confirmation
      // form before they refuse on the role; the refusal itself still happens
      // first (before the rate limit), so the same isError is expected.
    } finally {
      await client.close();
    }
  });

  it("marks remove_member destructive and invite_member not", async () => {
    const client = await connectInMemory(
      createServer(admin),
    );
    try {
      const listed = await client.rpc("tools/list");
      const tools = (listed.result?.tools ?? []) as Array<{
        name: string;
        annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
      }>;
      const byName = new Map(tools.map((tool) => [tool.name, tool.annotations]));
      expect(byName.get("remove_member")?.destructiveHint).toBe(true);
      expect(byName.get("invite_member")?.destructiveHint).toBe(false);
      expect(byName.get("get_company_settings")?.readOnlyHint).toBe(true);
      expect(byName.get("list_my_companies")?.readOnlyHint).toBe(true);
    } finally {
      await client.close();
    }
  });
});
