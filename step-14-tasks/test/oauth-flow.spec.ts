import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./auth-db";

beforeAll(async () => {
  await migrate();
});

// The Worker's public origin in tests (see vitest.config.ts).
const ORIGIN = "https://worker.example.com";
const REDIRECT_URI = "http://127.0.0.1:8787/callback";

// The form posts the sign-in page makes are URL-encoded. The pages escape the
// signed query for HTML, so a test has to decode it the way a browser does.
const decodeEntities = (value = "") =>
  value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");

function mergeCookies(current: string, response: Response): string {
  for (const line of response.headers.getSetCookie()) {
    const pair = line.split(";")[0]!;
    const name = pair.split("=")[0]!;
    current = [
      ...current.split("; ").filter((c) => c && !c.startsWith(`${name}=`)),
      pair,
    ].join("; ");
  }
  return current;
}

async function request(
  path: string,
  init: RequestInit & { cookie?: string } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  // Workers' fetch follows redirects by default; these tests assert on the
  // redirect itself, the way a browser's address bar would see it.
  const { cookie: _cookie, ...rest } = init;
  return exports.default!.fetch(
    new Request(`${ORIGIN}${path}`, { redirect: "manual", ...rest, headers }),
  );
}

// The URL a page response sends the browser to, whether it arrives as a
// Location header or as the JSON body Better Auth returns to API callers.
async function redirectTarget(response: Response): Promise<string> {
  const location = response.headers.get("location");
  if (location) return location;
  const body = (await response.json()) as { url?: string };
  if (!body.url) throw new Error("response has no redirect target");
  return body.url;
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  return { verifier, challenge };
}

// One end-to-end walk through the pages a real browser sees. This is the test
// that would have caught the sign-in POST calling oauth2Continue without
// `postLogin`, which threw "Missing parameters" and became a 1101 page.
describe("OAuth sign-in pages", () => {
  it("walks a new user from authorize to a working /mcp token", async () => {
    const stamp = Date.now();

    // A client needs an owner, so create one through the sign-in page first.
    const owner = await request("/sign-in", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        email: `owner-${stamp}@example.com`,
        password: "correct-horse-battery",
        name: "Owner",
        intent: "signup",
      }),
    });
    const ownerCookie = mergeCookies("", owner);
    expect(
      owner.status,
      `owner sign-up: ${(await owner.clone().text()).slice(0, 120)}`,
    ).toBe(302);

    const created = await request("/api/auth/oauth2/create-client", {
      method: "POST",
      cookie: ownerCookie,
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
      },
      body: JSON.stringify({
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
        client_name: "test client",
        application_type: "native",
      }),
    });
    expect(created.status).toBe(201);
    const { client_id: clientId } = (await created.json()) as {
      client_id: string;
    };

    const { verifier, challenge } = await pkce();
    const authorize = await request(
      `/api/auth/oauth2/authorize?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "state-123",
        resource: `${ORIGIN}/mcp`,
        scope: "openid profile",
      })}`,
    );
    const signInUrl = new URL(await redirectTarget(authorize), ORIGIN);
    expect(signInUrl.pathname).toBe("/sign-in");

    // 1. The sign-in page renders.
    const signInPage = await request(
      `${signInUrl.pathname}${signInUrl.search}`,
    );
    expect(signInPage.status).toBe(200);
    expect(await signInPage.text()).toContain("Sign in to Stockroom");

    // 2. Posting the form signs the new user in and resumes the flow. Before
    // the fix this call failed and the user saw an error page.
    const oauthQuery = decodeEntities(
      signInUrl.search.replace(/^\?/, ""),
    );
    const signedIn = await request("/sign-in", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        oauth_query: oauthQuery,
        email: `user-${stamp}@example.com`,
        password: "correct-horse-battery",
        name: "User",
        intent: "signup",
      }),
    });
    expect(signedIn.status).toBe(302);
    const selectUrl = new URL(signedIn.headers.get("location")!, ORIGIN);
    expect(selectUrl.pathname).toBe("/select-company");
    const userCookie = mergeCookies("", signedIn);

    // 3. Choose the personal company.
    const selectPage = await request(
      `${selectUrl.pathname}${selectUrl.search}`,
      { cookie: userCookie },
    );
    expect(selectPage.status).toBe(200);
    const organizationId = (await selectPage.text()).match(
      /<option value="([^"]+)"/,
    )?.[1];
    expect(organizationId).toBeDefined();

    const selected = await request("/select-company", {
      method: "POST",
      cookie: userCookie,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        oauth_query: decodeEntities(selectUrl.search.replace(/^\?/, "")),
        organizationId: organizationId!,
      }),
    });
    expect(selected.status).toBe(302);
    const consentUrl = new URL(selected.headers.get("location")!, ORIGIN);
    expect(consentUrl.pathname).toBe("/consent");

    // 4. Allow access.
    const consentPage = await request(
      `${consentUrl.pathname}${consentUrl.search}`,
      { cookie: userCookie },
    );
    expect(consentPage.status).toBe(200);
    // CSP form-action also restricts where the form's response may redirect;
    // the client's registered return origin must be allowed or the browser
    // blocks the redirect back to it.
    const csp = consentPage.headers.get("content-security-policy") ?? "";
    expect(csp).toMatch(/form-action[^;]*'self'/);
    expect(csp).toContain("http://127.0.0.1:8787");
    const consentQuery = decodeEntities(
      (await consentPage.text()).match(
        /name="oauth_query" value="([^"]+)"/,
      )?.[1],
    );
    expect(consentQuery).toBeTruthy();

    const consented = await request("/consent", {
      method: "POST",
      cookie: userCookie,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ oauth_query: consentQuery!, accept: "yes" }),
    });
    expect(consented.status).toBe(302);
    const callback = new URL(consented.headers.get("location")!);
    expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT_URI);
    expect(callback.searchParams.get("state")).toBe("state-123");
    const code = callback.searchParams.get("code");
    expect(code).toBeTruthy();

    // 5. The code trades for an access token, and that token opens /mcp.
    const token = await request("/api/auth/oauth2/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: ORIGIN,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier,
      }),
    });
    expect(token.status).toBe(200);
    const { access_token: accessToken } = (await token.json()) as {
      access_token: string;
    };
    expect(accessToken).toBeTruthy();

    const mcp = await request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcp.status).toBe(200);
  });
});
