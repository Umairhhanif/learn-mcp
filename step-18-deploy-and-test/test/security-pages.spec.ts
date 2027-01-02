import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./auth-db";

// Prompt 5 (R11): every page route that accepts a POST refuses a cross-site
// origin, and every rendered page carries a CSP that blocks inline scripts and
// foreign form actions.

const ORIGIN = "https://worker.example.com";

async function post(path: string, headers: Record<string, string>): Promise<Response> {
  return exports.default!.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams({ email: "user@example.com" }),
    }),
  );
}

beforeAll(async () => {
  await migrate();
});

describe("page routes refuse cross-site POSTs (CSRF)", () => {
  const routes = [
    "/sign-in",
    "/consent",
    "/select-company",
    "/accept-invitation",
    "/company/sso",
    "/sign-in-sso",
  ];

  it("refuses a POST whose Origin is another site", async () => {
    for (const path of routes) {
      const response = await post(path, {
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      });
      expect(response.status, path).toBe(403);
      expect(await response.text(), path).toMatch(/Cross-origin request refused/);
      expect(response.headers.get("location"), path).toBeNull();
      expect(response.headers.get("set-cookie"), path).toBeNull();
    }
  });

  it("refuses Origin: null unless Fetch Metadata says same-origin", async () => {
    const response = await post("/sign-in", {
      origin: "null",
      "sec-fetch-site": "cross-site",
    });
    expect(response.status).toBe(403);
  });

  it("sets a locked-down CSP on every page, including form-action 'self'", async () => {
    const page = await exports.default!.fetch(
      new Request(`${ORIGIN}/sign-in`, { redirect: "manual" }),
    );
    expect(page.status).toBe(200);
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toMatch(/form-action[^;]*'self'/);
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  });
});
