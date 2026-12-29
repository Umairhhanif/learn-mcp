import { exports } from "cloudflare:workers";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { auth } from "../src/auth";
import * as schema from "../src/db/schema";
import { db, migrate, seedCompany } from "./auth-db";

const WORKER_URL = "https://worker.example.com";

function cookieOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

async function signUp(email: string): Promise<string> {
  const response = await auth.api.signUpEmail({
    body: { email, password: "correct-horse-battery", name: email },
    asResponse: true,
  });
  expect(response.status).toBe(200);
  return cookieOf(response);
}

beforeAll(async () => {
  await migrate();
});

describe("per-company SSO page", () => {
  it("sends a signed-out visitor to sign in", async () => {
    const response = await exports.default!.fetch(`${WORKER_URL}/company/sso`, {
      // The test fetch follows redirects by default; inspect the redirect itself.
      redirect: "manual",
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/sign-in");
  });

  it("shows the company SSO form to an admin", async () => {
    const cookie = await signUp("sso-admin@example.com");
    const response = await exports.default!.fetch(`${WORKER_URL}/company/sso`, {
      headers: { cookie },
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Single sign-on");
    expect(body).toContain('name="clientSecret"');
  });

  it("refuses a member with a clear message", async () => {
    const cookie = await signUp("sso-member@example.com");
    const [user] = await db
      .select()
      .from(schema.user)
      .where(eq(schema.user.email, "sso-member@example.com"));
    await seedCompany("org-sso-member", user!.id, "member");
    await auth.api.setActiveOrganization({
      body: { organizationId: "org-sso-member" },
      headers: new Headers({ cookie }),
    });

    const response = await exports.default!.fetch(`${WORKER_URL}/company/sso`, {
      headers: { cookie },
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("Only a company admin");
  });

  it("offers company SSO on the sign-in page", async () => {
    const response = await exports.default!.fetch(`${WORKER_URL}/sign-in`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('action="/sign-in-sso"');
  });
});

describe("SSO provider isolation (R10)", () => {
  it("refuses to sign a company A user in through company B's provider", async () => {
    // Alice already has an account and a company of her own.
    await signUp("alice@acme.test");
    const [alice] = await db
      .select()
      .from(schema.user)
      .where(eq(schema.user.email, "alice@acme.test"));
    await db
      .update(schema.user)
      .set({ emailVerified: true })
      .where(eq(schema.user.id, alice!.id));

    // Bob is the admin of company B and has linked an OIDC provider whose
    // email domain is acme.test, the same domain as Alice's account.
    await signUp("bob@company-b.test");
    const [bob] = await db
      .select()
      .from(schema.user)
      .where(eq(schema.user.email, "bob@company-b.test"));
    await seedCompany("org-sso-b", bob!.id, "admin");
    const issuer = "https://idp.example.com";
    await db.insert(schema.ssoProvider).values({
      id: "sso-b-row",
      issuer,
      oidcConfig: JSON.stringify({
        issuer,
        clientId: "client-b",
        clientSecret: "secret-b",
        authorizationEndpoint: `${issuer}/authorize`,
        tokenEndpoint: `${issuer}/token`,
        userInfoEndpoint: `${issuer}/userinfo`,
        jwksEndpoint: `${issuer}/jwks`,
      }),
      userId: bob!.id,
      providerId: "sso-b",
      organizationId: "org-sso-b",
      domain: "acme.test",
    });

    const sessionsBefore = await db
      .select()
      .from(schema.session)
      .where(eq(schema.session.userId, alice!.id));

    // The identity provider asserts a verified email, as a real IdP would.
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${issuer}/token`) {
        return new Response(
          JSON.stringify({
            access_token: "at-1",
            token_type: "Bearer",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === `${issuer}/userinfo`) {
        return new Response(
          JSON.stringify({
            sub: "idp-alice",
            email: "alice@acme.test",
            email_verified: true,
            name: "Alice",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const start = await auth.api.signInSSO({
        body: {
          email: "alice@acme.test",
          callbackURL: `${WORKER_URL}/sign-in/sso-callback`,
        },
        asResponse: true,
      });
      expect(start.status).toBe(200);
      const stateCookie = cookieOf(start);
      const { url } = (await start.json()) as { url: string };
      const parsed = new URL(url);
      expect(parsed.searchParams.get("state")).toBeTruthy();

      const callback = await exports.default!.fetch(
        `${WORKER_URL}/api/auth/sso/callback/sso-b?code=test-code&state=${encodeURIComponent(parsed.searchParams.get("state")!)}`,
        {
          headers: { cookie: stateCookie },
          redirect: "manual",
        },
      );
      expect(callback.status).toBe(302);
      const location = new URL(
        callback.headers.get("location")!,
        WORKER_URL,
      );
      expect(location.searchParams.get("error")).toBe("account not linked");

      // No session cookie was issued, no account was linked to the provider,
      // and Alice was not added to company B.
      expect(
        callback.headers
          .getSetCookie()
          .some((value) => value.includes("session_token")),
      ).toBe(false);
      const sessionsAfter = await db
        .select()
        .from(schema.session)
        .where(eq(schema.session.userId, alice!.id));
      expect(sessionsAfter).toHaveLength(sessionsBefore.length);
      expect(
        await db
          .select()
          .from(schema.account)
          .where(eq(schema.account.providerId, "sso-b")),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(schema.member)
          .where(
            and(
              eq(schema.member.organizationId, "org-sso-b"),
              eq(schema.member.userId, alice!.id),
            ),
          ),
      ).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
