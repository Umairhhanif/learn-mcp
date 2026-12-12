import { exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import * as schema from "../src/db/schema";
import { auth } from "../src/auth";
import { listCompanies } from "../src/tenant";
import { db, migrate } from "./auth-db";

beforeAll(async () => {
  await migrate();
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
});
