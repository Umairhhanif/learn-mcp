import { exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import * as schema from "../src/db/schema";
import { auth, MCP_ISSUER, MCP_RESOURCE } from "../src/auth";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../src/auth-plugins";
import { listCompanies } from "../src/tenant";
import { db, migrate, seedCompany } from "./auth-db";

beforeAll(async () => {
  await migrate();
  await seedCompany("org-sec", "user-sec", "member");
});

// These requests go through the real Worker entry point, so they check the
// authorization boundary in front of /mcp without needing a signed-in user.
const WORKER_URL = "https://worker.example.com";

const mcpRequest = (headers: HeadersInit = {}) =>
  exports.default!.fetch(`${WORKER_URL}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

// Mint a token signed by this server's own signing key, so the tests can
// vary one claim (audience, issuer, expiry, scope) at a time. The real OAuth
// flow is exercised end to end in oauth-flow.spec.ts.
async function mintToken(payload: Record<string, unknown>): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        sub: "user-sec",
        org_id: "org-sec",
        azp: "test-client",
        iat: now,
        exp: now + 300,
        iss: MCP_ISSUER,
        aud: MCP_RESOURCE,
        scope: READ_SCOPE,
        ...payload,
      },
    },
  });
  return token;
}

const callTool = (
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) =>
  exports.default!.fetch(`${WORKER_URL}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });

describe("MCP authorization boundary", () => {
  it("challenges a request with no token", async () => {
    const response = await mcpRequest();
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      "resource_metadata=",
    );
  });

  it("refuses a token it did not issue", async () => {
    const response = await mcpRequest({ authorization: "Bearer not-a-token" });
    expect(response.status).toBe(401);
  });

  it("publishes protected resource metadata at the URL the 401 advertises", async () => {
    const challenge = await mcpRequest();
    expect(challenge.status).toBe(401);
    const header = challenge.headers.get("www-authenticate") ?? "";
    const metadataUrl = header.match(/resource_metadata="([^"]+)"/)?.[1];
    expect(metadataUrl, header).toBeDefined();

    const response = await exports.default!.fetch(metadataUrl!);
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as {
      resource?: string;
      authorization_servers?: string[];
    };
    expect(metadata.resource).toBe(`${WORKER_URL}/mcp`);
    expect(metadata.authorization_servers?.length).toBeGreaterThan(0);
  });

  it("signs a new user up with a personal company", async () => {
    // The HTTP sign-in route needs a browser form post, which the test
    // binding does not forward with a body, so call the same API it calls.
    const signUp = await auth.api.signUpEmail({
      body: {
        email: "new-user@example.com",
        password: "correct-horse-battery",
        name: "New User",
      },
      asResponse: true,
    });
    expect(signUp.status).toBe(200);

    const [user] = await db
      .select()
      .from(schema.user)
      .where(eq(schema.user.email, "new-user@example.com"));
    expect(user).toBeDefined();
    const companies = await listCompanies(user.id);
    expect(companies).toHaveLength(1);
    expect(companies[0]?.role).toBe("owner");
  });

  it("returns 401 when the token's audience is another server", async () => {
    const token = await mintToken({ aud: "https://other.example.com/mcp" });
    const response = await mcpRequest({ authorization: `Bearer ${token}` });
    expect(response.status).toBe(401);
  });

  it("returns 401 when the token was issued by another server", async () => {
    const token = await mintToken({ iss: "https://evil.example.com" });
    const response = await mcpRequest({ authorization: `Bearer ${token}` });
    expect(response.status).toBe(401);
  });

  it("returns 401 when the token has expired", async () => {
    const token = await mintToken({
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    const response = await mcpRequest({ authorization: `Bearer ${token}` });
    expect(response.status).toBe(401);
  });

  it("returns 401 when the token has no azp claim", async () => {
    const token = await mintToken({ azp: undefined });
    const response = await mcpRequest({ authorization: `Bearer ${token}` });
    expect(response.status).toBe(401);
  });

  it("refuses a tool outside the token's scopes with 403 insufficient_scope", async () => {
    const token = await mintToken({ scope: READ_SCOPE });
    const response = await callTool(token, "create_order");
    expect(response.status).toBe(403);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("insufficient_scope");
    expect(challenge).toContain(WRITE_SCOPE);
  });

  it("runs a read tool with the read scope", async () => {
    const token = await mintToken({ scope: READ_SCOPE });
    const response = await callTool(token, "list_my_companies");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("org-sec");
  });

  it("still re-checks the company role from the database after the scope check", async () => {
    const token = await mintToken({ scope: ADMIN_SCOPE });
    const response = await callTool(token, "list_company_members");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Only a company admin");
  });
});
