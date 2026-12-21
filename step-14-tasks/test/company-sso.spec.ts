import { exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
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
