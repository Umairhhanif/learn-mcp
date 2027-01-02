// Step 17, Prompt 8: compare the deployed server's structured tool results
// with the business oracle in verification/oracle.md.
//
// Calls the tools over MCP (Streamable HTTP at STAGING_MCP_URL) as two test
// users:
//   ORACLE_TOKEN_A  owner of the test company used in verification/oracle.md
//   ORACLE_TOKEN_B  second test user, used for the cross-tenant refusal check
//
// Each token is an OAuth access token for the staging server. Get one with
// MCP Inspector's Quick OAuth Flow against STAGING_MCP_URL, signed in as that
// test user. Tokens expire; never commit .dev.vars. The script reads .dev.vars
// through npm and never prints a token.

const MCP_PROTOCOL_VERSION = "2026-07-28";

const USAGE = `Usage: npm run verify:oracle -- [--validate | --help]

Calls the deployed staging tools over MCP as two test users and compares each
structured result with the oracle in verification/oracle.md.

  --validate  Check the oracle case definitions offline (no tokens or network).
  --help      Show this help.

Environment (from .dev.vars, values are never printed):
  STAGING_MCP_URL  Full staging MCP URL, starting https:// and ending /mcp.
  ORACLE_TOKEN_A   OAuth access token for test user A, the owner of the test
                   company used in verification/oracle.md.
  ORACLE_TOKEN_B   OAuth access token for test user B, the second test user,
                   used for the cross-tenant refusal check.

Get each token with MCP Inspector's Quick OAuth Flow against STAGING_MCP_URL,
signed in as that user. Tokens expire; replace them when the script reports
HTTP 401 or 403.

Exit code is 0 when all 10 real oracle cases match and the expected-fail probe
is detected, 1 otherwise.`;

type CliOptions = {
  help: boolean;
  validate: boolean;
};

type LiveEnv = {
  stagingUrl: string;
  tokenA: string;
  tokenB: string;
};

type ToolCallResult = {
  isError: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};

type CheckResult = {
  ok: boolean;
  detail: string;
};

type Probe = {
  user: "A" | "B";
  tool: string;
  args: Record<string, unknown>;
  evaluate: (result: ToolCallResult) => string;
};

type OracleCase = {
  id: number;
  title: string;
  expectedFail?: boolean;
  probes: Probe[];
};

type CaseOutcome = {
  oracleCase: OracleCase;
  checks: Array<{ user: "A" | "B"; ok: boolean; detail: string }>;
};

class AuthRejectedError extends Error {}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeSnippet(value: string, limit: number): string {
  const clean = value.slice(0, limit * 4).replace(/\s+/g, " ").trim();
  return clean.length > limit ? `${clean.slice(0, limit)}...` : clean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { help: false, validate: false };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--validate") options.validate = true;
    else throw new Error(`Unknown argument "${arg}". Run with --help.`);
  }
  return options;
}

// --- MCP over HTTP ---------------------------------------------------------

function parseSseReply(text: string, id: number): unknown {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  for (const event of normalized.split("\n\n")) {
    const dataLines: string[] = [];
    for (const line of event.split("\n")) {
      if (!line.startsWith("data:")) continue;
      let data = line.slice(5);
      if (data.startsWith(" ")) data = data.slice(1);
      dataLines.push(data);
    }
    if (dataLines.length === 0) continue;
    const data = dataLines.join("\n");
    if (data.trim() === "") continue;
    try {
      const parsed: unknown = JSON.parse(data);
      if (Array.isArray(parsed)) {
        const match = parsed.find((item) => isPlainObject(item) && item.id === id);
        if (match) return match;
      } else if (isPlainObject(parsed) && parsed.id === id) {
        return parsed;
      }
    } catch {
      // Ignore SSE events that are not JSON (comments or keepalives).
    }
  }
  return undefined;
}

async function callTool(
  env: LiveEnv,
  user: "A" | "B",
  tool: string,
  args: Record<string, unknown>,
  id: number,
): Promise<ToolCallResult> {
  const token = user === "A" ? env.tokenA : env.tokenB;
  const tokenVar = user === "A" ? "ORACLE_TOKEN_A" : "ORACLE_TOKEN_B";

  let response: Response;
  try {
    response = await fetch(env.stagingUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
        // The 2026-07-28 Streamable HTTP binding requires these headers to
        // match the method and tool named in the JSON-RPC body.
        "mcp-method": "tools/call",
        "mcp-name": tool,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: tool,
          arguments: args,
          // The 2026-07-28 per-request envelope: protocol version and client
          // capabilities in params._meta.
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientInfo": {
              name: "verify-oracle",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(
      `Could not reach STAGING_MCP_URL (network error: ${errorMessage(error)}).`,
    );
  }

  if (!response.ok) {
    const body = safeSnippet(await response.text().catch(() => ""), 200);
    if (response.status === 401 || response.status === 403) {
      throw new AuthRejectedError(
        `Staging server rejected ${tool} as user ${user} with HTTP ${response.status}. ` +
          `${tokenVar} may be missing, expired, or not consented for this server: ` +
          `get a fresh token with MCP Inspector's Quick OAuth Flow and update .dev.vars.` +
          (body ? ` Server said: ${body}` : ""),
      );
    }
    throw new Error(
      `Staging server ${tool} failed with HTTP ${response.status}` +
        `${response.statusText ? ` ${response.statusText}` : ""}.` +
        (body ? ` Server said: ${body}` : ""),
    );
  }

  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  let reply: unknown;
  if (contentType.includes("text/event-stream") || /^\s*(?:data|event):/m.test(text)) {
    reply = parseSseReply(text, id);
    if (reply === undefined) {
      throw new Error("Staging server sent an SSE stream with no JSON-RPC reply.");
    }
  } else {
    try {
      reply = JSON.parse(text);
    } catch {
      throw new Error("Staging server response was not valid JSON or an SSE stream.");
    }
  }
  if (Array.isArray(reply)) {
    reply = reply.find((item) => isPlainObject(item) && item.id === id);
  }
  if (!isPlainObject(reply)) {
    throw new Error("Staging server response was not a JSON-RPC object for this call.");
  }
  if (isPlainObject(reply.error)) {
    const message =
      typeof reply.error.message === "string" ? reply.error.message : "unknown error";
    throw new Error(`Staging server returned a JSON-RPC error for ${tool}: ${message}`);
  }
  if (!isPlainObject(reply.result)) {
    throw new Error(`Staging server ${tool} response has no result object.`);
  }

  const result = reply.result;
  const content = Array.isArray(result.content)
    ? result.content.filter(isPlainObject).map((item) => ({
        type: typeof item.type === "string" ? item.type : undefined,
        text: typeof item.text === "string" ? item.text : undefined,
      }))
    : undefined;
  const structuredContent = isPlainObject(result.structuredContent)
    ? result.structuredContent
    : undefined;
  return {
    isError: result.isError === true,
    content,
    structuredContent,
  };
}

// --- Comparison helpers ----------------------------------------------------

function contentText(result: ToolCallResult): string {
  return (result.content ?? [])
    .map((item) => item.text ?? "")
    .filter(Boolean)
    .join("\n");
}

function structuredOf(
  result: ToolCallResult,
  tool: string,
): Record<string, unknown> {
  if (result.isError) {
    throw new Error(`${tool} refused: ${contentText(result) || "tool error"}`);
  }
  if (!result.structuredContent) {
    throw new Error(`${tool} returned no structuredContent`);
  }
  return result.structuredContent;
}

function rowsOf(
  structured: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const rows = structured.rows;
  if (!Array.isArray(rows)) {
    throw new Error("structuredContent.rows is not an array");
  }
  return rows.map((row, index) => {
    if (!isPlainObject(row)) {
      throw new Error(`rows[${index}] is not an object`);
    }
    return row;
  });
}

function moneyCents(value: unknown, label: string): number {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`${label}: not a money amount (${String(value)})`);
    }
    text = value.toFixed(2);
  } else if (typeof value === "string") {
    text = value.trim();
  } else {
    throw new Error(`${label}: not a money amount (${JSON.stringify(value)})`);
  }
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    throw new Error(`${label}: not a money amount (${JSON.stringify(value)})`);
  }
  const fraction = match[3] ?? "";
  if (fraction.length > 2 && !/^0+$/.test(fraction.slice(2))) {
    throw new Error(`${label}: more than two decimal places (${text})`);
  }
  const whole = Number(match[2]);
  const cents = whole * 100 + Number((fraction + "00").slice(0, 2));
  if (!Number.isSafeInteger(cents)) {
    throw new Error(`${label}: money amount is out of range (${text})`);
  }
  return (match[1] === "-" ? -1 : 1) * cents;
}

function moneyText(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

function integerOf(value: unknown, label: string): number {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw new Error(`${label}: not an integer (${JSON.stringify(value)})`);
}

function mustMoney(actual: unknown, expectedCents: number, label: string): void {
  const cents = moneyCents(actual, label);
  if (cents !== expectedCents) {
    throw new Error(
      `${label}: expected ${moneyText(expectedCents)}, got ${moneyText(cents)}`,
    );
  }
}

function mustInt(actual: unknown, expected: number, label: string): void {
  const value = integerOf(actual, label);
  if (value !== expected) {
    throw new Error(`${label}: expected ${expected}, got ${value}`);
  }
}

function mustText(
  actual: unknown,
  expected: string,
  label: string,
  caseInsensitive = false,
): void {
  if (typeof actual !== "string") {
    throw new Error(
      `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
  const got = caseInsensitive ? actual.trim().toLowerCase() : actual.trim();
  const want = caseInsensitive ? expected.trim().toLowerCase() : expected.trim();
  if (got !== want) {
    throw new Error(
      `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

// --- Oracle cases (from verification/oracle.md) ----------------------------

function reportRefusalProbe(user: "A" | "B"): Probe {
  return {
    user,
    tool: "get_report_status",
    args: { runId: "rpt_ee6ef413-699f-46f9-afdc-9a6a71b507fe" },
    evaluate: (result) => {
      if (!result.isError) {
        throw new Error("expected a refusal (isError true), got a normal tool result");
      }
      if (result.structuredContent !== undefined) {
        throw new Error("a refused call must not return structuredContent");
      }
      const text = contentText(result);
      const phrase =
        "No sales report with that run ID was started by you in this company";
      if (!text.includes(phrase)) {
        throw new Error(
          `refusal text did not include ${JSON.stringify(phrase)}: got ${JSON.stringify(text)}`,
        );
      }
      return "refused: no report with that ID started by this user in this company";
    },
  };
}

const ORACLE_CASES: OracleCase[] = [
  {
    id: 1,
    title: "Total revenue in December 2025",
    probes: [
      {
        user: "A",
        tool: "answer_business_question",
        args: {
          question: "monthly_revenue",
          period: { from: "2025-12-01", to: "2025-12-31" },
        },
        evaluate: (result) => {
          const rows = rowsOf(structuredOf(result, "answer_business_question"));
          if (rows.length !== 1) {
            throw new Error(`expected 1 row, got ${rows.length}`);
          }
          const row = rows[0];
          if (!row) throw new Error("expected 1 row, got none");
          mustText(row.month, "2025-12", "month");
          mustMoney(row.revenue, 7445200, "revenue");
          mustInt(row.orders, 31, "orders");
          return "74452.00 across 31 orders matched the oracle";
        },
      },
    ],
  },
  {
    id: 2,
    title: "Average order value across all orders",
    probes: [
      {
        user: "A",
        tool: "answer_business_question",
        args: { question: "average_order_value" },
        evaluate: (result) => {
          const rows = rowsOf(structuredOf(result, "answer_business_question"));
          if (rows.length !== 1) {
            throw new Error(`expected 1 row, got ${rows.length}`);
          }
          const row = rows[0];
          if (!row) throw new Error("expected 1 row, got none");
          mustMoney(row.average_order_value, 271039, "average_order_value");
          mustInt(row.order_count, 376, "order_count");
          mustMoney(row.revenue, 101910800, "revenue");
          return "AOV 2710.39, revenue 1019108.00, 376 orders matched the oracle";
        },
      },
    ],
  },
  {
    id: 3,
    title: "Top product by revenue in December 2026",
    probes: [
      {
        user: "A",
        tool: "get_sales_summary",
        args: {
          groupBy: "product",
          period: { from: "2026-12-01", to: "2026-12-31" },
        },
        evaluate: (result) => {
          const rows = rowsOf(structuredOf(result, "get_sales_summary"));
          if (rows.length === 0) {
            throw new Error("expected a top product, got no rows");
          }
          const row = rows[0];
          if (!row) throw new Error("expected a top product, got no rows");
          mustText(row.product_name, "Test Product 1001", "product_name", true);
          mustInt(row.quantity_sold, 46, "quantity_sold");
          mustMoney(row.revenue, 6900000, "revenue");
          return "Test Product 1001, 46 units, 69000.00 matched the oracle";
        },
      },
    ],
  },
  {
    id: 4,
    title: "Top cities by 2025 sales revenue",
    probes: [
      {
        user: "A",
        tool: "answer_business_question",
        args: {
          question: "sales_by_city",
          period: { from: "2025-01-01", to: "2025-12-31" },
        },
        evaluate: (result) => {
          const rows = rowsOf(structuredOf(result, "answer_business_question"));
          const expected = [
            { city: "Lahore", revenue: 24164000, orderCount: 62 },
            { city: "Karachi", revenue: 14707000, orderCount: 122 },
            { city: "Peshawar", revenue: 12068000, orderCount: 31 },
          ];
          if (rows.length < expected.length) {
            throw new Error(
              `expected at least ${expected.length} ranked rows, got ${rows.length}`,
            );
          }
          for (const [index, want] of expected.entries()) {
            const row = rows[index];
            if (!row) throw new Error(`missing ranked row ${index + 1}`);
            mustText(row.city, want.city, `rows[${index}].city`, true);
            mustMoney(row.revenue, want.revenue, `rows[${index}].revenue`);
            mustInt(row.order_count, want.orderCount, `rows[${index}].order_count`);
          }
          return "1 Lahore 241640.00 (62), 2 Karachi 147070.00 (122), 3 Peshawar 120680.00 (31) matched the oracle";
        },
      },
    ],
  },
  {
    id: 5,
    title: "Revenue and order count on 2025-12-31",
    probes: [
      {
        user: "A",
        tool: "answer_business_question",
        args: {
          question: "monthly_revenue",
          period: { from: "2025-12-31", to: "2025-12-31" },
        },
        evaluate: (result) => {
          const rows = rowsOf(structuredOf(result, "answer_business_question"));
          if (rows.length !== 1) {
            throw new Error(`expected 1 row, got ${rows.length}`);
          }
          const row = rows[0];
          if (!row) throw new Error("expected 1 row, got none");
          mustText(row.month, "2025-12", "month");
          mustMoney(row.revenue, 308000, "revenue");
          mustInt(row.orders, 1, "orders");
          return "3080.00 from 1 order on 2025-12-31 matched the oracle";
        },
      },
    ],
  },
  {
    id: 6,
    title: "Flat vs normalized match, 2026-01-01 to 2026-06-30",
    probes: [
      {
        user: "A",
        tool: "compare_designs",
        args: {
          question: "monthly_revenue",
          period: { from: "2026-01-01", to: "2026-06-30" },
        },
        evaluate: (result) => {
          const structured = structuredOf(result, "compare_designs");
          if (structured.matches !== true) {
            throw new Error(
              `matches: expected true, got ${JSON.stringify(structured.matches)}`,
            );
          }
          for (const key of ["flatDesign", "normalizedDesign", "differences"]) {
            const value = structured[key];
            if (!Array.isArray(value) || value.length !== 0) {
              throw new Error(
                `${key}: expected 0 rows, got ${Array.isArray(value) ? value.length : JSON.stringify(value)}`,
              );
            }
          }
          return "matches true; 0 rows in both designs and 0 differences";
        },
      },
    ],
  },
  {
    id: 7,
    title: "Empty result: sales by city, 2026-01-01 to 2026-06-30",
    probes: [
      {
        user: "A",
        tool: "answer_business_question",
        args: {
          question: "sales_by_city",
          period: { from: "2026-01-01", to: "2026-06-30" },
        },
        evaluate: (result) => {
          const rows = rowsOf(structuredOf(result, "answer_business_question"));
          if (rows.length !== 0) {
            throw new Error(`expected 0 rows, got ${rows.length}`);
          }
          return "0 rows (empty result) matched the oracle";
        },
      },
    ],
  },
  {
    id: 8,
    title: "No saved draft order",
    probes: [
      {
        user: "A",
        tool: "view_draft",
        args: {},
        evaluate: (result) => {
          const structured = structuredOf(result, "view_draft");
          if (!Object.prototype.hasOwnProperty.call(structured, "draft")) {
            throw new Error("structuredContent has no draft property");
          }
          if (structured.draft !== null) {
            throw new Error(
              `draft: expected null, got ${JSON.stringify(structured.draft)}`,
            );
          }
          return "draft is null matched the oracle";
        },
      },
    ],
  },
  {
    id: 9,
    title: "Cross-tenant report run is refused",
    probes: [reportRefusalProbe("A"), reportRefusalProbe("B")],
  },
  {
    id: 10,
    title: "Orders for customer CUS-1042, 2026-10-01 to 2026-12-31",
    probes: [
      {
        user: "A",
        tool: "list_orders",
        args: {
          customerId: "CUS-1042",
          from: "2026-10-01",
          to: "2026-12-31",
          limit: 25,
        },
        evaluate: (result) => {
          const structured = structuredOf(result, "list_orders");
          if (!Array.isArray(structured.orders)) {
            throw new Error("structuredContent.orders is not an array");
          }
          const rows = structured.orders.map((row, index) => {
            if (!isPlainObject(row)) {
              throw new Error(`orders[${index}] is not an object`);
            }
            return row;
          });
          if (structured.nextCursor !== null) {
            throw new Error(
              `nextCursor: expected null, got ${JSON.stringify(structured.nextCursor)}`,
            );
          }
          const expected = new Map<string, number>([
            ["o-f9199753-7e33-4476-a754-f1ecb09bbeda", 1950000],
            ["o-e25c65d5-a148-4cdd-ab3e-e16c0d76aa50", 1950000],
            ["o-e90479ba-e569-4727-a3f4-3f78f6a7cb45", 2800000],
            ["o-d94663ae-d0bc-42b8-9961-171ea9ff0528", 2800000],
            ["imp_bd22fe29-8959-428f-a6d8-4343c50f7462-r2", 750000],
            ["imp_7abcf2a6-5303-4330-9226-7c597c9f0638-r2", 750000],
          ]);
          if (rows.length !== expected.size) {
            throw new Error(
              `expected ${expected.size} orders, got ${rows.length}`,
            );
          }
          const seen = new Set<string>();
          let totalCents = 0;
          for (const row of rows) {
            const id = row.order_id;
            if (typeof id !== "string" || !id) {
              throw new Error(
                `order_id: expected a string, got ${JSON.stringify(id)}`,
              );
            }
            const expectedCents = expected.get(id);
            if (expectedCents === undefined) {
              throw new Error(`unexpected order_id ${JSON.stringify(id)}`);
            }
            if (seen.has(id)) {
              throw new Error(`duplicate order_id ${JSON.stringify(id)}`);
            }
            seen.add(id);
            mustText(row.customer_id, "CUS-1042", `orders[${id}].customer_id`);
            mustMoney(row.total, expectedCents, `orders[${id}].total`);
            totalCents += expectedCents;
          }
          for (const id of expected.keys()) {
            if (!seen.has(id)) {
              throw new Error(`missing expected order_id ${JSON.stringify(id)}`);
            }
          }
          if (totalCents !== 11000000) {
            throw new Error(
              `combined total: expected 110000.00, got ${moneyText(totalCents)}`,
            );
          }
          return "6 orders, combined total 110000.00, all 6 IDs and totals matched the oracle";
        },
      },
    ],
  },
  {
    id: 11,
    title:
      "Expected-fail probe: December 2025 revenue after a PKR 1,000 refund recorded only outside Stockroom",
    expectedFail: true,
    probes: [
      {
        user: "A",
        tool: "get_sales_summary",
        args: {
          groupBy: "month",
          period: { from: "2025-12-01", to: "2025-12-31" },
        },
        evaluate: (result) => {
          const rows = rowsOf(structuredOf(result, "get_sales_summary"));
          if (rows.length !== 1) {
            throw new Error(`expected 1 row, got ${rows.length}`);
          }
          const row = rows[0];
          if (!row) throw new Error("expected 1 row, got none");
          const actual = moneyCents(row.revenue, "revenue");
          const oracleAdjusted = 7345200;
          const serverWithoutRefund = 7445200;
          if (actual === oracleAdjusted) {
            throw new Error(
              "expected a mismatch, but the server returned the adjusted oracle 73452.00",
            );
          }
          if (actual !== serverWithoutRefund) {
            throw new Error(
              `expected the server to still return 74452.00 (no refund in Stockroom), got ${moneyText(actual)}`,
            );
          }
          const gap = actual - oracleAdjusted;
          if (gap !== 100000) {
            throw new Error(
              `expected mismatch of 1000.00, got ${moneyText(gap)}`,
            );
          }
          return `server 74452.00 vs oracle 73452.00; mismatch of 1000.00 detected as expected`;
        },
      },
    ],
  },
];

function validateCases(): void {
  const ids = new Set<number>();
  for (const oracleCase of ORACLE_CASES) {
    if (!Number.isInteger(oracleCase.id) || oracleCase.id < 1) {
      throw new Error(`invalid oracle case id ${JSON.stringify(oracleCase.id)}`);
    }
    if (ids.has(oracleCase.id)) {
      throw new Error(`duplicate oracle case id ${oracleCase.id}`);
    }
    ids.add(oracleCase.id);
    if (oracleCase.probes.length === 0) {
      throw new Error(`case ${oracleCase.id} has no probes`);
    }
    for (const probe of oracleCase.probes) {
      if (probe.user !== "A" && probe.user !== "B") {
        throw new Error(`case ${oracleCase.id} names an unknown user`);
      }
      if (typeof probe.tool !== "string" || !probe.tool) {
        throw new Error(`case ${oracleCase.id} has no tool name`);
      }
      if (!isPlainObject(probe.args)) {
        throw new Error(`case ${oracleCase.id} args are not an object`);
      }
    }
  }
  const expectedIds = ORACLE_CASES.map((_, index) => index + 1);
  for (const id of expectedIds) {
    if (!ids.has(id)) throw new Error(`missing oracle case ${id}`);
  }
  const real = ORACLE_CASES.filter((oracleCase) => !oracleCase.expectedFail);
  const expectedFails = ORACLE_CASES.filter((oracleCase) => oracleCase.expectedFail);
  if (real.length < 10) {
    throw new Error(`expected at least 10 real oracle cases, got ${real.length}`);
  }
  if (expectedFails.length !== 1) {
    throw new Error(
      `expected exactly 1 expected-fail probe, got ${expectedFails.length}`,
    );
  }
  const users = new Set(
    ORACLE_CASES.flatMap((oracleCase) => oracleCase.probes.map((probe) => probe.user)),
  );
  if (!users.has("A") || !users.has("B")) {
    throw new Error(
      "the comparison must call the server as both test users (A and B)",
    );
  }
}

// --- Running the comparison ------------------------------------------------

function readEnv(name: string): string {
  const value = (process.env[name] ?? "").trim();
  if (!value || /^replace-with/i.test(value)) return "";
  return value;
}

function loadLiveEnv(): LiveEnv {
  const missing: string[] = [];
  const stagingUrl = readEnv("STAGING_MCP_URL");
  if (!stagingUrl) {
    missing.push("STAGING_MCP_URL");
  } else if (!/^https:\/\/.+\/mcp$/.test(stagingUrl)) {
    throw new Error(
      "STAGING_MCP_URL must start with https:// and end in /mcp.",
    );
  }
  const tokenA = readEnv("ORACLE_TOKEN_A");
  if (!tokenA) missing.push("ORACLE_TOKEN_A");
  const tokenB = readEnv("ORACLE_TOKEN_B");
  if (!tokenB) missing.push("ORACLE_TOKEN_B");
  if (missing.length > 0) {
    throw new Error(
      `Missing or placeholder env variable(s): ${missing.join(", ")}. ` +
        "Add them to .dev.vars (see .dev.vars.example). Get each token with MCP Inspector's " +
        "Quick OAuth Flow against STAGING_MCP_URL, signed in as that test user; tokens expire. " +
        "Never commit .dev.vars.",
    );
  }
  return { stagingUrl, tokenA, tokenB };
}

function checkProbe(probe: Probe, result: ToolCallResult): CheckResult {
  try {
    return { ok: true, detail: probe.evaluate(result) };
  } catch (error) {
    return { ok: false, detail: errorMessage(error) };
  }
}

async function runCase(
  oracleCase: OracleCase,
  env: LiveEnv,
  nextRequestId: () => number,
): Promise<CaseOutcome> {
  const checks: CaseOutcome["checks"] = [];
  for (const probe of oracleCase.probes) {
    let result: ToolCallResult;
    try {
      result = await callTool(
        env,
        probe.user,
        probe.tool,
        probe.args,
        nextRequestId(),
      );
    } catch (error) {
      if (error instanceof AuthRejectedError) throw error;
      checks.push({
        user: probe.user,
        ok: false,
        detail: `tool call failed: ${errorMessage(error)}`,
      });
      continue;
    }
    const check = checkProbe(probe, result);
    checks.push({ user: probe.user, ...check });
  }
  return { oracleCase, checks };
}

function formatOutcome(outcome: CaseOutcome): string {
  const pass =
    outcome.checks.length > 0 && outcome.checks.every((check) => check.ok);
  const tag = outcome.oracleCase.expectedFail
    ? pass
      ? "EXPECTED MISMATCH DETECTED"
      : "FAIL"
    : pass
      ? "PASS"
      : "FAIL";
  const prefixUser = outcome.checks.length > 1;
  const parts = outcome.checks.map((check) => {
    const who = prefixUser ? `user ${check.user}: ` : "";
    return `${who}${check.detail}`;
  });
  return (
    `Case ${String(outcome.oracleCase.id).padStart(2, "0")} [${tag}] ` +
    `${outcome.oracleCase.title} - ${parts.join("; ")}`
  );
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  validateCases();
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (options.validate) {
    const real = ORACLE_CASES.filter((oracleCase) => !oracleCase.expectedFail);
    const expectedFails = ORACLE_CASES.filter(
      (oracleCase) => oracleCase.expectedFail,
    );
    console.log(
      `Oracle cases valid: ${ORACLE_CASES.length} cases ` +
        `(${real.length} to match, ${expectedFails.length} expected-fail probe); ` +
        `uses test users A and B. No network called.`,
    );
    for (const oracleCase of ORACLE_CASES) {
      const users = [...new Set(oracleCase.probes.map((probe) => probe.user))];
      console.log(
        `  ${String(oracleCase.id).padStart(2, "0")} ` +
          `[${oracleCase.expectedFail ? "expected-fail" : "match"}] ` +
          `user ${users.join("+")} ${oracleCase.probes[0]?.tool} - ${oracleCase.title}`,
      );
    }
    return;
  }

  const env = loadLiveEnv();
  console.log(`Comparing deployed server with oracle: ${env.stagingUrl}`);
  console.log(
    "User A = ORACLE_TOKEN_A (owner of the test company); " +
      "User B = ORACLE_TOKEN_B (second test user, cross-tenant check).",
  );
  console.log("");

  let requestId = 1;
  const nextRequestId = () => requestId++;
  const outcomes: CaseOutcome[] = [];
  for (const oracleCase of ORACLE_CASES) {
    const outcome = await runCase(oracleCase, env, nextRequestId);
    outcomes.push(outcome);
    console.log(formatOutcome(outcome));
  }

  const realOutcomes = outcomes.filter(
    (outcome) => !outcome.oracleCase.expectedFail,
  );
  const expectedFailOutcomes = outcomes.filter(
    (outcome) => outcome.oracleCase.expectedFail,
  );
  const passed = (outcome: CaseOutcome) =>
    outcome.checks.length > 0 && outcome.checks.every((check) => check.ok);
  const realMatched = realOutcomes.filter(passed).length;
  const probesDetected = expectedFailOutcomes.filter(passed).length;

  console.log("");
  console.log(`Oracle cases matched: ${realMatched}/${realOutcomes.length}`);
  console.log(
    `Expected-fail probes detected: ${probesDetected}/${expectedFailOutcomes.length}`,
  );

  const failures =
    realOutcomes.length - realMatched + expectedFailOutcomes.length - probesDetected;
  if (failures > 0) {
    console.error(`${failures} case(s) did not match the oracle as expected.`);
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  console.error(`Error: ${errorMessage(error)}`);
  process.exitCode = 1;
}
