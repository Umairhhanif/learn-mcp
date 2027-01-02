import type { AuthInfo } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { connectInMemory } from "./mcp-client";
import { migrate, seedCompany } from "./auth-db";
import { createServer, handler } from "../src/index";
import type { Tenant } from "../src/tenant";
import { CONFIRMATION_TTL_SECONDS } from "../src/security";

// Prompt 4: destructive tools pause with a form-mode elicitation sealed to the
// company, user, tool name, arguments and a short expiry. Clients that cannot
// show a form get the two-call fallback: a summary and a sealed token, sent
// back with the confirmation word on the next call. A retry whose state is
// missing, changed, expired, or comes from another user or company is refused
// before the action runs.

const ORG_A = "org-confirm-a";
const ORG_B = "org-confirm-b";

// One admin per test, because UserState keeps 20 write calls a minute per
// user and every paused call counts as a write call.
const U = {
  form: "user-confirm-form",
  decline: "user-confirm-decline",
  changed: "user-confirm-changed",
  expired: "user-confirm-expired",
  missing: "user-confirm-missing",
  minter: "user-confirm-minter",
  sameCompanyReplay: "user-confirm-same-company-replay",
  otherCompanyReplay: "user-confirm-other-b-replay",
  otherArgs: "user-confirm-other-args",
  fallbackSimple: "user-confirm-fb-simple",
  fallbackModern: "user-confirm-fb-modern",
  fallbackRefusals: "user-confirm-fb-refusals",
  fallbackArgs: "user-confirm-fb-args",
};

beforeAll(async () => {
  await migrate();
  await seedCompany(ORG_A, U.form, "admin");
  await seedCompany(ORG_A, U.decline, "admin");
  await seedCompany(ORG_A, U.changed, "admin");
  await seedCompany(ORG_A, U.expired, "admin");
  await seedCompany(ORG_A, U.missing, "admin");
  await seedCompany(ORG_A, U.minter, "admin");
  await seedCompany(ORG_A, U.sameCompanyReplay, "admin");
  await seedCompany(ORG_A, U.otherArgs, "admin");
  await seedCompany(ORG_A, U.fallbackSimple, "admin");
  await seedCompany(ORG_A, U.fallbackModern, "admin");
  await seedCompany(ORG_A, U.fallbackRefusals, "admin");
  await seedCompany(ORG_A, U.fallbackArgs, "admin");
  await seedCompany(ORG_B, U.otherCompanyReplay, "admin");
});

const adminOf = (orgId: string, userId: string): Tenant => ({
  orgId,
  userId,
  role: "admin",
  tier: "shared",
});

type Reply = {
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
};

// Drive the 2026-07-28 wire path over HTTP, the way a modern client does:
// the capabilities travel in the per-request _meta envelope, and every
// request carries the standard headers. This is the only path where an
// input_required pause with a form can be served.
async function modernCall(
  tenant: Tenant,
  params: { name: string; arguments?: Record<string, unknown> } & Record<
    string,
    unknown
  >,
  options: { elicitation?: boolean } = {},
): Promise<Reply> {
  const method = "tools/call";
  const authInfo: AuthInfo = {
    token: "test-token",
    clientId: "test-client",
    scopes: ["stockroom:read", "stockroom:write", "stockroom:admin"],
    extra: { tenant },
  };
  const response = await handler.fetch(
    new Request("https://worker.example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        "mcp-name": params.name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "vitest",
              version: "0.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities":
              options.elicitation === false ? {} : { elicitation: {} },
          },
        },
      }),
    }),
    { authInfo },
  );
  const text = await response.text();
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const lines = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(lines.at(-1)!) as Reply;
  }
  return JSON.parse(text) as Reply;
}

type Paused = {
  resultType?: string;
  inputRequests?: Record<
    string,
    {
      method?: string;
      params?: {
        mode?: string;
        message?: string;
        requestedSchema?: {
          properties?: Record<string, unknown>;
          required?: string[];
        };
      };
    }
  >;
  requestState?: string;
};

function paused(reply: Reply): Paused {
  expect(reply.error).toBeUndefined();
  const result = reply.result as Paused | undefined;
  expect(result?.resultType).toBe("input_required");
  return result!;
}

type Pending = {
  status?: string;
  summary?: string;
  confirmationToken?: string;
  confirmationWord?: string;
};

function pendingToken(reply: Reply): Pending {
  expect(reply.error).toBeUndefined();
  const result = reply.result as {
    resultType?: string;
    isError?: boolean;
    structuredContent?: Pending;
  };
  expect(result.isError, JSON.stringify(reply)).not.toBe(true);
  expect(["complete", undefined]).toContain(result.resultType);
  expect(result.structuredContent?.status).toBe("confirmation_required");
  return result.structuredContent!;
}

function invalidState(reply: Reply) {
  expect(reply.error?.code).toBe(-32602);
  expect(reply.error?.message).toMatch(/Invalid or expired requestState/i);
}

// Flip the first character of the signature so the token is changed for sure.
// The last base64url character carries 2 unused padding bits, so flipping it
// (for example "A" to "B") can decode to the very same signature bytes.
function tamper(token: string): string {
  const dot = token.lastIndexOf(".");
  const signature = token.slice(dot + 1);
  const changed = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
  return `${token.slice(0, dot + 1)}${changed}`;
}

describe("destructive tools ask before they act (elicitation)", () => {
  it("shows a form naming the action and the word, and clears the draft only after the word is typed", async () => {
    const a = adminOf(ORG_A, U.form);
    const first = await modernCall(a, {
      name: "clear_draft",
      arguments: {},
    });
    const form = paused(first);
    expect(form.requestState, "the pause must seal a requestState").toMatch(
      /^v1\./,
    );
    const request = form.inputRequests?.CLEAR;
    expect(request?.method).toBe("elicitation/create");
    expect(request?.params?.mode).toBe("form");
    expect(request?.params?.message).toContain("draft order");
    expect(request?.params?.message).toContain("CLEAR");
    expect(request?.params?.message).toMatch(/never asks for a password/i);
    expect(request?.params?.requestedSchema?.properties?.CLEAR).toBeDefined();
    expect(request?.params?.requestedSchema?.required).toEqual(["CLEAR"]);

    // A retry with a wrong word asks again and changes nothing.
    const wrong = await modernCall(a, {
      name: "clear_draft",
      arguments: {},
      requestState: form.requestState,
      inputResponses: {
        CLEAR: { action: "accept", content: { CLEAR: "clear!" } },
      },
    });
    const again = paused(wrong);
    expect(again.requestState).toMatch(/^v1\./);
    expect(JSON.stringify(wrong.result)).not.toContain('"cleared":true');

    // The word typed in the form (any case) opens the gate this round.
    const confirmed = await modernCall(a, {
      name: "clear_draft",
      arguments: {},
      requestState: again.requestState,
      inputResponses: {
        CLEAR: { action: "accept", content: { CLEAR: "clear" } },
      },
    });
    expect(confirmed.error).toBeUndefined();
    const result = confirmed.result as {
      resultType?: string;
      structuredContent?: { cleared?: boolean };
    };
    expect(result.resultType).toBe("complete");
    expect(result.structuredContent?.cleared).toBe(true);
  });

  it("re-asks when the form is declined and changes nothing", async () => {
    const a = adminOf(ORG_A, U.decline);
    for (const action of ["decline", "cancel"]) {
      const first = await modernCall(a, {
        name: "clear_draft",
        arguments: {},
      });
      const form = paused(first);

      const declined = await modernCall(a, {
        name: "clear_draft",
        arguments: {},
        requestState: form.requestState,
        inputResponses: { CLEAR: { action } },
      });
      expect(declined.error).toBeUndefined();
      const result = declined.result as {
        resultType?: string;
        isError?: boolean;
        structuredContent?: { status?: string };
        content?: Array<{ text?: string }>;
      };
      expect(result.isError).not.toBe(true);
      expect(result.resultType).toBe("complete");
      expect(result.structuredContent).toEqual({
        status: "not_confirmed",
        summary: expect.stringContaining("draft order"),
      });
      expect(result.content?.[0]?.text).toMatch(/Not confirmed/i);
      expect(result.content?.[0]?.text).toMatch(/Nothing was changed/i);
      expect(JSON.stringify(declined.result)).not.toContain('"cleared":true');
    }
  });

  it("refuses a changed requestState before the tool runs", async () => {
    const a = adminOf(ORG_A, U.changed);
    const first = await modernCall(a, {
      name: "clear_draft",
      arguments: {},
    });
    const form = paused(first);

    const retry = await modernCall(a, {
      name: "clear_draft",
      arguments: {},
      requestState: tamper(form.requestState!),
      inputResponses: {
        CLEAR: { action: "accept", content: { CLEAR: "CLEAR" } },
      },
    });
    invalidState(retry);
  });

  it("refuses an expired requestState", async () => {
    const a = adminOf(ORG_A, U.expired);
    const first = await modernCall(a, {
      name: "clear_draft",
      arguments: {},
    });
    const form = paused(first);

    const now = Date.now();
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(now + (CONFIRMATION_TTL_SECONDS + 5) * 1000);
    try {
      const retry = await modernCall(a, {
        name: "clear_draft",
        arguments: {},
        requestState: form.requestState,
        inputResponses: {
          CLEAR: { action: "accept", content: { CLEAR: "CLEAR" } },
        },
      });
      invalidState(retry);
    } finally {
      clock.mockRestore();
    }
  });

  it("refuses a retry with no state at all, and changes nothing", async () => {
    const a = adminOf(ORG_A, U.missing);
    const bare = await modernCall(a, {
      name: "clear_draft",
      arguments: {},
      inputResponses: {
        CLEAR: { action: "accept", content: { CLEAR: "CLEAR" } },
      },
    });
    // No sealed state: the gate treats it as a fresh call and asks again.
    const form = paused(bare);
    expect(form.inputRequests?.CLEAR).toBeDefined();
    expect(JSON.stringify(bare.result)).not.toContain('"cleared":true');
  });

  it("refuses a confirmation replayed by another user in the same company", async () => {
    const minter = adminOf(ORG_A, U.minter);
    const replayer = adminOf(ORG_A, U.sameCompanyReplay);
    const first = await modernCall(minter, {
      name: "clear_draft",
      arguments: {},
    });
    const form = paused(first);

    const replay = await modernCall(replayer, {
      name: "clear_draft",
      arguments: {},
      requestState: form.requestState,
      inputResponses: {
        CLEAR: { action: "accept", content: { CLEAR: "CLEAR" } },
      },
    });
    invalidState(replay);
  });

  it("refuses a confirmation replayed by a user from another company", async () => {
    const minter = adminOf(ORG_A, U.minter);
    const replayer = adminOf(ORG_B, U.otherCompanyReplay);
    const first = await modernCall(minter, {
      name: "clear_draft",
      arguments: {},
    });
    const form = paused(first);

    const replay = await modernCall(replayer, {
      name: "clear_draft",
      arguments: {},
      requestState: form.requestState,
      inputResponses: {
        CLEAR: { action: "accept", content: { CLEAR: "CLEAR" } },
      },
    });
    invalidState(replay);
  });

  it("re-asks when the state was minted for other arguments or another tool", async () => {
    const a = adminOf(ORG_A, U.otherArgs);

    // Minted for removing one address...
    const forOne = await modernCall(a, {
      name: "remove_member",
      arguments: { email: "first@example.com" },
    });
    const form = paused(forOne);
    expect(form.inputRequests?.REMOVE?.params?.message).toContain(
      "first@example.com",
    );

    // ...and retried with a different address: asks again, removes nothing.
    const otherArgs = await modernCall(a, {
      name: "remove_member",
      arguments: { email: "second@example.com" },
      requestState: form.requestState,
      inputResponses: {
        REMOVE: { action: "accept", content: { REMOVE: "REMOVE" } },
      },
    });
    const again = paused(otherArgs);
    expect(again.requestState).toMatch(/^v1\./);
    expect(JSON.stringify(otherArgs.result)).not.toContain("removedUserId");

    // A state minted for clear_draft sent to remove_member: same.
    const forClear = await modernCall(a, {
      name: "clear_draft",
      arguments: {},
    });
    const clearForm = paused(forClear);
    const otherTool = await modernCall(a, {
      name: "remove_member",
      arguments: { email: "third@example.com" },
      requestState: clearForm.requestState,
      inputResponses: {
        REMOVE: { action: "accept", content: { REMOVE: "REMOVE" } },
      },
    });
    paused(otherTool);
    expect(JSON.stringify(otherTool.result)).not.toContain("removedUserId");
  });
});

describe("two-call fallback for clients without elicitation", () => {
  it("returns a summary and a sealed token first, and changes nothing until it is sent back", async () => {
    const client = await connectInMemory(
      createServer(adminOf(ORG_A, U.fallbackSimple)),
    );
    try {
      const first = await client.rpc("tools/call", {
        name: "clear_draft",
        arguments: {},
      });
      const pending = pendingToken(first);
      expect(pending.summary).toContain("draft order");
      expect(pending.confirmationToken).toMatch(/^v1\./);
      expect(pending.confirmationWord).toBe("CLEAR");

      // The second call sends the token back with the word.
      const confirmed = await client.rpc("tools/call", {
        name: "clear_draft",
        arguments: {
          confirmationToken: pending.confirmationToken,
          confirmationWord: "CLEAR",
        },
      });
      const result = confirmed.result as {
        resultType?: string;
        structuredContent?: { cleared?: boolean };
      };
      expect(result.resultType).toBeUndefined();
      expect(result.structuredContent?.cleared).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("offers the fallback over the modern wire path when the client declares no elicitation", async () => {
    const a = adminOf(ORG_A, U.fallbackModern);
    const first = await modernCall(
      a,
      { name: "clear_draft", arguments: {} },
      { elicitation: false },
    );
    const pending = pendingToken(first);

    const confirmed = await modernCall(
      a,
      {
        name: "clear_draft",
        arguments: {
          confirmationToken: pending.confirmationToken,
          confirmationWord: pending.confirmationWord,
        },
      },
      { elicitation: false },
    );
    expect(confirmed.error).toBeUndefined();
    const result = confirmed.result as {
      resultType?: string;
      structuredContent?: { cleared?: boolean };
    };
    expect(result.resultType).toBe("complete");
    expect(result.structuredContent?.cleared).toBe(true);
  });

  it("refuses a wrong word, a changed token and a token from another company", async () => {
    const clientA = await connectInMemory(createServer(adminOf(ORG_A, U.fallbackRefusals)));
    const clientB = await connectInMemory(createServer(adminOf(ORG_B, U.otherCompanyReplay)));
    try {
      const first = await clientA.rpc("tools/call", {
        name: "clear_draft",
        arguments: {},
      });
      const pending = pendingToken(first);

      // Wrong word: asks again, does not clear.
      const wrongWord = await clientA.rpc("tools/call", {
        name: "clear_draft",
        arguments: {
          confirmationToken: pending.confirmationToken,
          confirmationWord: "MAYBE",
        },
      });
      pendingToken(wrongWord);
      expect(JSON.stringify(wrongWord.result)).not.toContain('"cleared":true');

      // Changed token: asks again, does not clear.
      const changed = await clientA.rpc("tools/call", {
        name: "clear_draft",
        arguments: {
          confirmationToken: tamper(pending.confirmationToken!),
          confirmationWord: "CLEAR",
        },
      });
      pendingToken(changed);
      expect(JSON.stringify(changed.result)).not.toContain('"cleared":true');

      // The token is sealed for company A's admin; company B's admin cannot
      // spend it.
      const crossCompany = await clientB.rpc("tools/call", {
        name: "clear_draft",
        arguments: {
          confirmationToken: pending.confirmationToken,
          confirmationWord: "CLEAR",
        },
      });
      pendingToken(crossCompany);
      expect(JSON.stringify(crossCompany.result)).not.toContain('"cleared":true');
    } finally {
      await clientA.close();
      await clientB.close();
    }
  });

  it("keeps the arguments in the token: a token for one email cannot remove another", async () => {
    const client = await connectInMemory(createServer(adminOf(ORG_A, U.fallbackArgs)));
    try {
      const first = await client.rpc("tools/call", {
        name: "remove_member",
        arguments: { email: "first@example.com" },
      });
      const pending = pendingToken(first);

      const otherEmail = await client.rpc("tools/call", {
        name: "remove_member",
        arguments: {
          email: "second@example.com",
          confirmationToken: pending.confirmationToken,
          confirmationWord: pending.confirmationWord,
        },
      });
      pendingToken(otherEmail);
      expect(JSON.stringify(otherEmail.result)).not.toContain("removedUserId");
    } finally {
      await client.close();
    }
  });
});
