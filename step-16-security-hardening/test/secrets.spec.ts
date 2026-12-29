import { McpServer } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { attachAudit } from "../src/audit";
import { redactError, redactSecrets } from "../src/redact";
import { connectInMemory } from "./mcp-client";
import { migrate } from "./auth-db";

// Prompt 6 (R6): no secret appears in logs, errors or tool results. The
// redactor scrubs credential shapes and the literal values of every secret
// env var; the audit wrapper applies it to tool results and thrown errors.

const tenant = {
  orgId: "org-secrets",
  userId: "user-secrets",
};

beforeAll(async () => {
  await migrate();
});

describe("secret redaction", () => {
  it("scrubs connection strings, tokens and credential assignments", () => {
    const text = [
      "connect failed for postgresql://sales_connector:sup3rs3cret@ep-x-pooler.neon.tech/db?sslmode=require",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJl",
      "header Basic dXNlcjpwYXNzd29yZA==",
      "webhook secret whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
      'password="hunter2hunter2" client_secret: "oauth-secret-value" api_key=abc123xyz',
    ].join(" | ");

    const out = redactSecrets(text);
    for (const secret of [
      "sup3rs3cret",
      "eyJhbGciOiJIUzI1NiJ9",
      "dXNlcjpwYXNzd29yZA",
      "whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY",
      "hunter2hunter2",
      "oauth-secret-value",
      "abc123xyz",
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("postgresql://[redacted]");
    expect(out).toContain("Bearer [redacted]");
    expect(out).toContain("Basic [redacted]");
    expect(out).toContain("whsec_[redacted]");
    expect(out).toContain('password="[redacted]"');
  });

  it("scrubs the literal value of configured secret env vars", () => {
    const hmacSecret = process.env.HMAC_SECRET ?? "";
    const authSecret = process.env.BETTER_AUTH_SECRET ?? "";
    expect(hmacSecret.length).toBeGreaterThanOrEqual(8);
    expect(authSecret.length).toBeGreaterThanOrEqual(8);

    const out = redactSecrets(
      `HMAC failed with ${hmacSecret}; auth failed with ${authSecret}.`,
    );
    expect(out).not.toContain(hmacSecret);
    expect(out).not.toContain(authSecret);
    expect(out).toContain("[redacted]");
  });

  it("redactError returns only the scrubbed message", () => {
    const error = new Error(
      "password authentication failed for postgresql://user:leakme123@db.example/x",
    );
    const out = redactError(error);
    expect(out).not.toContain("leakme123");
    expect(out).toContain("postgresql://[redacted]");
  });
});

describe("tool results and errors never carry secrets", () => {
  it("redacts returned text, structuredContent and thrown error messages", async () => {
    const server = new McpServer({ name: "test-secrets", version: "0.0.0" });
    attachAudit(server, tenant);

    const leaky = "postgresql://user:s3cretpass@db.example/x";
    server.registerTool(
      "leaky_error",
      {
        title: "Leaky error",
        inputSchema: z.object({}).strict(),
      },
      async () => ({
        content: [
          {
            type: "text" as const,
            text: `Could not query (${leaky}) with Bearer abcdefghijklmnop`,
          },
        ],
        isError: true as const,
      }),
    );
    server.registerTool(
      "leaky_data",
      {
        title: "Leaky data",
        inputSchema: z.object({}).strict(),
      },
      async () => ({
        content: [
          {
            type: "text" as const,
            text: `token=${process.env.HMAC_SECRET}`,
          },
        ],
        structuredContent: {
          nested: { note: `webhook whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=` },
        },
      }),
    );
    server.registerTool(
      "throws_secret",
      {
        title: "Throws secret",
        inputSchema: z.object({}).strict(),
      },
      async () => {
        throw new Error(`could not connect: ${leaky}`);
      },
    );

    const client = await connectInMemory(server);
    try {
      const errorResult = await client.rpc("tools/call", {
        name: "leaky_error",
        arguments: {},
      });
      const errorText = JSON.stringify(errorResult.result);
      expect(errorText).not.toContain("s3cretpass");
      expect(errorText).not.toContain("abcdefghijklmnop");
      expect(errorText).toContain("[redacted]");

      const dataResult = await client.rpc("tools/call", {
        name: "leaky_data",
        arguments: {},
      });
      const dataText = JSON.stringify(dataResult.result);
      expect(dataText).not.toContain(process.env.HMAC_SECRET ?? "");
      expect(dataText).not.toContain("MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY");
      expect(dataText).toContain("[redacted]");

      // A thrown handler error comes back as an isError tool result whose
      // text carries the message: the wrapper scrubbed it before rethrowing.
      const thrown = await client.rpc("tools/call", {
        name: "throws_secret",
        arguments: {},
      });
      const thrownText = JSON.stringify(thrown.result);
      expect(thrown.result?.isError).toBe(true);
      expect(thrownText).not.toContain("s3cretpass");
      expect(thrownText).toContain("[redacted]");
    } finally {
      client.close();
    }
  });
});
