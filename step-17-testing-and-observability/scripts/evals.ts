import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Runs the step 17 eval set (evals/prompts.json) in two parts:
//   --choice     asks the Claude API which tool and arguments it would call
//                from the staging server's tools/list, without running tools
//   --connector  runs the read-only connector cases through the Messages API
//                MCP connector, which really calls read-only tools
// Reads .dev.vars through npm; never prints an API key or access token.

const root = process.cwd();
const evalsDir = join(root, "evals");
const promptsPath = join(evalsDir, "prompts.json");
const resultsJsonPath = join(evalsDir, "results.json");
const resultsMdPath = join(evalsDir, "results.md");

const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2026-10-21";
const MCP_CONNECTOR_BETA = "mcp-client-2026-11-21";
const MCP_PROTOCOL_VERSION = "2026-07-28";
const DEFAULT_MODEL = "claude-haiku-4-5-20251001";
const RETRY_DELAYS_MS = [1000, 3000];

const USAGE = `Usage: npm run evals -- [options]

Runs the step 17 eval set in evals/prompts.json against your staging server.

Modes (default: both, choice then connector):
  --choice            Choice-only eval: ask the Claude API which tool and
                      arguments it would call, without running tools.
  --connector         Connector eval: run the read-only connector cases
                      through the Messages API MCP connector.
  --validate          Check evals/prompts.json offline and exit (no env vars
                      or network needed).
  --case P05          Run only the named case(s); comma-separated, e.g.
                      --case P01,P05. Applies to the selected modes.
  --help              Show this help.

Environment (from .dev.vars, values are never printed):
  ANTHROPIC_API_KEY   Anthropic API key. Live runs cost a little per run.
  STAGING_MCP_URL     Full staging MCP URL, starting https:// and ending /mcp.
  MCP_ACCESS_TOKEN    OAuth access token for the staging server (get one with
                      MCP Inspector Quick OAuth Flow against the staging URL;
                      it expires).
  EVAL_MODEL          Optional model override (default ${DEFAULT_MODEL}).

Results are written to evals/results.json and evals/results.md.
Exit code is 1 if any selected case failed, 0 if all passed.`;

type CliOptions = {
  help: boolean;
  validate: boolean;
  choice: boolean;
  connector: boolean;
  cases: string[] | null;
};

type PromptCase = {
  id: string;
  persona: string;
  prompt: string;
  expected: {
    tool: string;
    args: Record<string, unknown>;
    widget: string | null;
  };
  connector: boolean;
};

type PromptFile = {
  version: number;
  description?: string;
  cases: PromptCase[];
};

type StagingTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint: boolean;
  widgetUri: string | null;
};

type LiveEnv = {
  apiKey: string;
  stagingUrl: string;
  accessToken: string;
  model: string;
};

type MatchResult =
  | { ok: true }
  | { ok: false; path: string; reason: string };

type ChoiceResult = {
  id: string;
  persona: string;
  prompt: string;
  expected: { tool: string; args: Record<string, unknown>; widget: string | null };
  actual: { tool: string | null; input: unknown };
  expectedWidget: string | null;
  actualWidget: string | null;
  toolOk: boolean;
  argsOk: boolean;
  widgetOk: boolean;
  ok: boolean;
  notes: string[];
  errors: string[];
};

type ConnectorResult = {
  id: string;
  persona: string;
  prompt: string;
  expected: { tool: string; args: Record<string, unknown>; widget: string | null };
  actual: { tool: string | null; input: unknown; serverName: string | null };
  expectedWidget: string | null;
  widget: string;
  widgetChecked: "manual";
  toolOk: boolean;
  argsOk: boolean;
  resultOk: boolean;
  toolError: boolean;
  toolErrorDetail: string | null;
  ok: boolean;
  notes: string[];
  errors: string[];
};

type ChoiceSection = {
  runAt: string;
  model?: string;
  total: number;
  passed: number;
  results: ChoiceResult[];
};

type ConnectorSection = {
  runAt: string;
  model?: string;
  total: number;
  passed: number;
  results: ConnectorResult[];
};

type ResultsState = {
  generatedAt: string;
  model: string;
  choice?: ChoiceSection;
  connector?: ConnectorSection;
};

type ConnectorSetup = {
  toolset: {
    type: "mcp_toolset";
    mcp_server_name: string;
    default_config: { enabled: boolean };
    configs: Record<string, { enabled: boolean }>;
  };
  servers: Array<{
    type: "url";
    url: string;
    name: string;
    authorization_token: string;
  }>;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function safeSnippet(value: string, limit: number): string {
  const clean = value.slice(0, limit * 4).replace(/\s+/g, " ").trim();
  return clean.length > limit ? `${clean.slice(0, limit)}...` : clean;
}

function describeValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === undefined) return "undefined";
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : safeSnippet(json, 80);
  } catch {
    return String(value);
  }
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    help: false,
    validate: false,
    choice: false,
    connector: false,
    cases: null,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? "";
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--validate") {
      options.validate = true;
    } else if (arg === "--choice") {
      options.choice = true;
    } else if (arg === "--connector") {
      options.connector = true;
    } else if (arg === "--case" || arg.startsWith("--case=")) {
      const raw = arg === "--case" ? argv[++index] : arg.slice("--case=".length);
      if (raw === undefined || raw.trim() === "" || raw.startsWith("--")) {
        throw new Error(
          "--case needs a case ID or comma-separated list, for example --case P05 or --case P01,P05.",
        );
      }
      const ids = raw
        .split(",")
        .map((id) => id.trim().toUpperCase())
        .filter((id) => id.length > 0);
      if (ids.length === 0) {
        throw new Error(
          "--case needs a case ID or comma-separated list, for example --case P05 or --case P01,P05.",
        );
      }
      options.cases = [...(options.cases ?? []), ...ids];
    } else {
      throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
    }
  }
  if (options.cases !== null) {
    const unique = [...new Set(options.cases)];
    for (const id of unique) {
      if (!/^P(0[1-9]|[12]\d|30)$/.test(id)) {
        throw new Error(`Invalid case ID "${id}". Use P01 to P30.`);
      }
    }
    options.cases = unique;
  }
  return options;
}

function validatePrompts(value: unknown): string[] {
  const problems: string[] = [];
  if (!isPlainObject(value)) return ["top level must be a JSON object"];
  if (value.version !== 1) {
    problems.push(`version must be 1 (got ${describeValue(value.version)})`);
  }
  if (!Array.isArray(value.cases)) {
    problems.push("cases must be an array");
    return problems;
  }
  if (value.cases.length !== 30) {
    problems.push(`cases must contain exactly 30 entries (got ${value.cases.length})`);
  }
  const seen = new Set<string>();
  for (const [index, rawCase] of value.cases.entries()) {
    const where = `cases[${index}]`;
    if (!isPlainObject(rawCase)) {
      problems.push(`${where} must be an object`);
      continue;
    }
    const id = rawCase.id;
    if (typeof id !== "string" || !/^P(0[1-9]|[12]\d|30)$/.test(id)) {
      problems.push(`${where}.id must be one of P01 to P30 (got ${describeValue(id)})`);
    } else {
      if (seen.has(id)) problems.push(`${where}.id "${id}" is duplicated`);
      seen.add(id);
    }
    if (typeof rawCase.persona !== "string" || rawCase.persona.trim() === "") {
      problems.push(`${where}.persona must be a non-empty string`);
    }
    if (typeof rawCase.prompt !== "string" || rawCase.prompt.trim() === "") {
      problems.push(`${where}.prompt must be a non-empty string`);
    }
    if (typeof rawCase.connector !== "boolean") {
      problems.push(`${where}.connector must be true or false`);
    }
    if (!isPlainObject(rawCase.expected)) {
      problems.push(`${where}.expected must be an object`);
      continue;
    }
    if (typeof rawCase.expected.tool !== "string" || rawCase.expected.tool.trim() === "") {
      problems.push(`${where}.expected.tool must be a non-empty string`);
    }
    if (!isPlainObject(rawCase.expected.args)) {
      problems.push(`${where}.expected.args must be a plain object`);
    }
    const widget = rawCase.expected.widget;
    if (!(widget === null || (typeof widget === "string" && widget.trim() !== ""))) {
      problems.push(`${where}.expected.widget must be a non-empty string or null`);
    }
  }
  if (value.cases.length === 30) {
    const missing: string[] = [];
    for (let n = 1; n <= 30; n++) {
      const id = `P${String(n).padStart(2, "0")}`;
      if (!seen.has(id)) missing.push(id);
    }
    if (missing.length > 0) {
      problems.push(`case IDs must cover P01 to P30; missing: ${missing.join(", ")}`);
    }
  }
  return problems;
}

async function loadPrompts(): Promise<PromptFile> {
  let raw: string;
  try {
    raw = await readFile(promptsPath, "utf8");
  } catch (error) {
    if (isEnoent(error)) {
      throw new Error(
        "evals/prompts.json was not found. Run this from the step-17-testing-and-observability folder.",
      );
    }
    throw new Error(`Could not read evals/prompts.json: ${errorMessage(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`evals/prompts.json is not valid JSON: ${errorMessage(error)}`);
  }
  const problems = validatePrompts(parsed);
  if (problems.length > 0) {
    throw new Error(`evals/prompts.json is invalid:\n- ${problems.join("\n- ")}`);
  }
  return parsed as PromptFile;
}

function childPath(base: string, key: string): string {
  return base === "" ? key : `${base}.${key}`;
}

function indexPath(base: string, index: number): string {
  return `${base}[${index}]`;
}

// expected.args is a match pattern: objects need every pattern key (extra model
// keys are ignored), arrays need the same length and order, primitives are
// strict, and the two marker objects match substrings / non-empty strings.
function matchPattern(pattern: unknown, actual: unknown, path = ""): MatchResult {
  if (isPlainObject(pattern)) {
    if (
      Object.prototype.hasOwnProperty.call(pattern, "$contains") &&
      typeof pattern.$contains === "string"
    ) {
      const needle = pattern.$contains;
      if (typeof actual !== "string") {
        return {
          ok: false,
          path,
          reason: `expected a string containing ${JSON.stringify(needle)}; got ${describeValue(actual)}`,
        };
      }
      if (!actual.toLowerCase().includes(needle.toLowerCase())) {
        return {
          ok: false,
          path,
          reason: `expected a string containing ${JSON.stringify(needle)} (case-insensitive); got ${describeValue(actual)}`,
        };
      }
      return { ok: true };
    }
    if (
      Object.prototype.hasOwnProperty.call(pattern, "$nonEmptyString") &&
      pattern.$nonEmptyString === true
    ) {
      if (typeof actual === "string" && actual.trim().length > 0) {
        return { ok: true };
      }
      return {
        ok: false,
        path,
        reason: `expected a non-empty string; got ${describeValue(actual)}`,
      };
    }
    if (!isPlainObject(actual)) {
      return {
        ok: false,
        path,
        reason: `expected an object; got ${describeValue(actual)}`,
      };
    }
    for (const key of Object.keys(pattern)) {
      const nextPath = childPath(path, key);
      if (!Object.prototype.hasOwnProperty.call(actual, key)) {
        return {
          ok: false,
          path: nextPath,
          reason: `missing key (expected ${describeValue(pattern[key])})`,
        };
      }
      const result = matchPattern(pattern[key], actual[key], nextPath);
      if (!result.ok) return result;
    }
    return { ok: true };
  }
  if (Array.isArray(pattern)) {
    if (!Array.isArray(actual)) {
      return {
        ok: false,
        path,
        reason: `expected an array; got ${describeValue(actual)}`,
      };
    }
    if (pattern.length !== actual.length) {
      return {
        ok: false,
        path,
        reason: `expected array of length ${pattern.length}; got ${actual.length}`,
      };
    }
    for (let index = 0; index < pattern.length; index++) {
      const result = matchPattern(pattern[index], actual[index], indexPath(path, index));
      if (!result.ok) return result;
    }
    return { ok: true };
  }
  if (pattern === actual) return { ok: true };
  return {
    ok: false,
    path,
    reason: `expected ${describeValue(pattern)}; got ${describeValue(actual)}`,
  };
}

function readLiveEnv(): LiveEnv {
  const missing = ["ANTHROPIC_API_KEY", "STAGING_MCP_URL", "MCP_ACCESS_TOKEN"].filter((name) => {
    const value = process.env[name];
    return typeof value !== "string" || value.trim() === "";
  });
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}. ` +
        `Add ${missing.length === 1 ? "it" : "them"} to .dev.vars (see .dev.vars.example); values are never printed.`,
    );
  }
  const apiKey = (process.env.ANTHROPIC_API_KEY ?? "").trim();
  const stagingUrl = (process.env.STAGING_MCP_URL ?? "").trim();
  const accessToken = (process.env.MCP_ACCESS_TOKEN ?? "").trim();
  const model = (process.env.EVAL_MODEL ?? "").trim() || DEFAULT_MODEL;

  if (!stagingUrl.startsWith("https://")) {
    throw new Error(
      "STAGING_MCP_URL must start with https:// (use your deployed staging server URL ending in /mcp).",
    );
  }
  if (stagingUrl.includes("<") || stagingUrl.includes("replace-with")) {
    throw new Error(
      "STAGING_MCP_URL still looks like the placeholder in .dev.vars.example; put your deployed staging MCP URL ending in /mcp there.",
    );
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(stagingUrl);
  } catch {
    throw new Error(
      "STAGING_MCP_URL is not a valid URL. Use the full staging MCP URL ending in /mcp.",
    );
  }
  if (!parsedUrl.pathname.endsWith("/mcp")) {
    throw new Error(
      "STAGING_MCP_URL must be the full staging MCP URL ending in /mcp.",
    );
  }
  if (accessToken.startsWith("replace-with")) {
    throw new Error(
      "MCP_ACCESS_TOKEN still looks like the placeholder in .dev.vars.example; put a fresh OAuth access token there (MCP Inspector Quick OAuth Flow).",
    );
  }
  if (apiKey.startsWith("replace-with")) {
    throw new Error(
      "ANTHROPIC_API_KEY still looks like the placeholder in .dev.vars.example; put your Anthropic API key there.",
    );
  }
  return { apiKey, stagingUrl, accessToken, model };
}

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

async function fetchStagingTools(url: string, token: string): Promise<StagingTool[]> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(
      `Could not reach the staging server at STAGING_MCP_URL (network error: ${errorMessage(error)}). Check the URL and your connection.`,
    );
  }

  if (!response.ok) {
    const body = safeSnippet(await response.text().catch(() => ""), 200);
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `Staging server rejected tools/list with HTTP ${response.status}. MCP_ACCESS_TOKEN may be missing, expired or wrong: ` +
          `get a fresh token with MCP Inspector's Quick OAuth Flow against STAGING_MCP_URL and update .dev.vars.` +
          (body ? ` Server said: ${body}` : ""),
      );
    }
    if (response.status === 404) {
      throw new Error(
        "Staging server returned HTTP 404 for tools/list. Check that STAGING_MCP_URL is the full staging URL ending in /mcp.",
      );
    }
    throw new Error(
      `Staging server tools/list failed with HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}.` +
        (body ? ` Server said: ${body}` : ""),
    );
  }

  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  let reply: unknown;
  if (contentType.includes("text/event-stream") || /^\s*(?:data|event):/m.test(text)) {
    reply = parseSseReply(text, 1);
    if (reply === undefined) {
      throw new Error("Staging server sent an SSE stream with no JSON-RPC reply for id 1.");
    }
  } else {
    try {
      reply = JSON.parse(text);
    } catch {
      throw new Error("Staging server tools/list response was not valid JSON or an SSE stream.");
    }
  }
  if (Array.isArray(reply)) {
    reply = reply.find((item) => isPlainObject(item) && item.id === 1);
  }
  if (!isPlainObject(reply)) {
    throw new Error("Staging server tools/list response was not a JSON-RPC object for id 1.");
  }
  if (isPlainObject(reply.error)) {
    const message =
      typeof reply.error.message === "string" ? reply.error.message : "unknown JSON-RPC error";
    throw new Error(`Staging server tools/list returned a JSON-RPC error: ${message}`);
  }
  if (!isPlainObject(reply.result) || !Array.isArray(reply.result.tools)) {
    throw new Error("Staging server tools/list response has no result.tools array.");
  }
  if (reply.result.tools.length === 0) {
    throw new Error("Staging server tools/list returned no tools.");
  }

  const tools: StagingTool[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of reply.result.tools.entries()) {
    if (!isPlainObject(raw)) {
      throw new Error(`Staging tools/list entry ${index} is not an object.`);
    }
    const name = raw.name;
    if (typeof name !== "string" || name.trim() === "") {
      throw new Error(`Staging tools/list entry ${index} has no valid name.`);
    }
    if (seen.has(name)) {
      throw new Error(`Staging tools/list has duplicate tool name "${name}".`);
    }
    seen.add(name);
    if (!isPlainObject(raw.inputSchema)) {
      throw new Error(`Staging tool "${name}" has no inputSchema object.`);
    }
    const description = typeof raw.description === "string" ? raw.description : "";
    const readOnlyHint =
      isPlainObject(raw.annotations) && raw.annotations.readOnlyHint === true;
    let widgetUri: string | null = null;
    if (isPlainObject(raw._meta) && isPlainObject(raw._meta.ui)) {
      const uri = raw._meta.ui.resourceUri;
      if (typeof uri === "string" && uri.trim() !== "") widgetUri = uri;
    }
    tools.push({ name, description, inputSchema: raw.inputSchema, readOnlyHint, widgetUri });
  }
  return tools;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postAnthropic(
  body: Record<string, unknown>,
  apiKey: string,
  betaHeader: string | undefined,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    "x-api-key": apiKey,
    "anthropic-version": ANTHROPIC_VERSION,
    "content-type": "application/json",
  };
  if (betaHeader) headers["anthropic-beta"] = betaHeader;

  let lastFailure = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    let response: Response;
    try {
      response = await fetch(ANTHROPIC_MESSAGES_URL, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      lastFailure = `network error: ${errorMessage(error)}`;
      if (attempt < RETRY_DELAYS_MS.length) {
        const delay = RETRY_DELAYS_MS[attempt] ?? 1000;
        console.error(
          `Anthropic API ${lastFailure}; retrying in ${delay / 1000}s (attempt ${attempt + 2} of 3)...`,
        );
        await sleep(delay);
        continue;
      }
      throw new Error(`Anthropic API request failed after 3 attempts (${lastFailure}).`);
    }

    if (response.ok) {
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        throw new Error("Anthropic API returned a response that was not valid JSON.");
      }
      if (!isPlainObject(parsed) || !Array.isArray(parsed.content)) {
        throw new Error("Anthropic API response did not include a content array.");
      }
      return parsed;
    }

    const retryable = response.status === 429 || response.status >= 500;
    const bodyText = safeSnippet(await response.text().catch(() => ""), 300);
    const statusText = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
    if (retryable) {
      if (attempt < RETRY_DELAYS_MS.length) {
        const delay = RETRY_DELAYS_MS[attempt] ?? 1000;
        console.error(
          `Anthropic API returned ${statusText}; retrying in ${delay / 1000}s (attempt ${attempt + 2} of 3)...`,
        );
        await sleep(delay);
        continue;
      }
      throw new Error(
        `Anthropic API request failed after 3 attempts (last: ${statusText}${bodyText ? `: ${bodyText}` : ""}).`,
      );
    }
    const hint =
      response.status === 401 || response.status === 403
        ? " Check ANTHROPIC_API_KEY; its value is never printed."
        : "";
    throw new Error(
      `Anthropic API request failed with ${statusText}.${hint}${bodyText ? ` Response: ${bodyText}` : ""}`,
    );
  }
  throw new Error(`Anthropic API request failed (${lastFailure || "unknown error"}).`);
}

const CHOICE_SYSTEM_PROMPT =
  "You are Stockroom's sales assistant for a sales manager and staff. Call exactly one tool that best fits the user's request. Choose the most specific tool and pass arguments that match what the user asked for. Do not reply in text; always call a tool.";

const CONNECTOR_SYSTEM_PROMPT =
  "You are Stockroom's sales assistant. Use the read-only tools provided to answer the user's request. Call the tool that best fits the request with arguments that match it, then answer briefly using only what the tools return. Never invent or guess data. If the tools cannot answer the request, say so briefly.";

function buildChoiceTools(tools: StagingTool[]): Array<{
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}> {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  }));
}

function evaluateChoice(
  testCase: PromptCase,
  response: Record<string, unknown>,
  toolsByName: Map<string, StagingTool>,
): ChoiceResult {
  const notes: string[] = [];
  const errors: string[] = [];
  const content = Array.isArray(response.content) ? response.content : [];

  let toolUse: Record<string, unknown> | null = null;
  for (const block of content) {
    if (isPlainObject(block) && block.type === "tool_use") {
      toolUse = block;
      break;
    }
  }

  let actualTool: string | null = null;
  let actualInput: unknown = null;
  if (toolUse) {
    actualTool = typeof toolUse.name === "string" ? toolUse.name : null;
    actualInput = toolUse.input ?? null;
    if (actualTool === null) errors.push("tool_use block had no tool name");
  } else {
    errors.push("no tool_use");
  }

  const expectedTool = testCase.expected.tool;
  const toolOk = actualTool !== null && actualTool === expectedTool;
  if (toolUse && !toolOk) {
    notes.push(
      `tool mismatch: expected "${expectedTool}", got ${actualTool === null ? "(none)" : `"${actualTool}"`}`,
    );
  }

  let argsOk = false;
  if (toolUse) {
    const match = matchPattern(testCase.expected.args, actualInput);
    argsOk = match.ok;
    if (!match.ok) {
      notes.push(
        `arguments mismatch at ${match.path === "" ? "(root)" : match.path}: ${match.reason}`,
      );
    }
  }

  const expectedWidget = testCase.expected.widget;
  const expectedToolEntry = toolsByName.get(expectedTool);
  const actualWidget = expectedToolEntry ? expectedToolEntry.widgetUri : null;
  if (!expectedToolEntry) {
    errors.push(`expected tool "${expectedTool}" is not in the staging server's tools/list`);
  }
  const widgetOk = expectedWidget === actualWidget;
  if (!widgetOk) {
    notes.push(
      `widget mismatch: expected ${expectedWidget === null ? "no widget" : expectedWidget}, ` +
        `staging declares ${actualWidget === null ? "no widget" : actualWidget}`,
    );
  }

  return {
    id: testCase.id,
    persona: testCase.persona,
    prompt: testCase.prompt,
    expected: {
      tool: expectedTool,
      args: testCase.expected.args,
      widget: testCase.expected.widget,
    },
    actual: { tool: actualTool, input: actualInput },
    expectedWidget,
    actualWidget,
    toolOk,
    argsOk,
    widgetOk,
    ok: toolOk && argsOk && widgetOk,
    notes,
    errors,
  };
}

function buildConnectorSetup(
  connectorCases: PromptCase[],
  tools: StagingTool[],
  stagingUrl: string,
  accessToken: string,
): ConnectorSetup {
  if (!stagingUrl.startsWith("https://")) {
    throw new Error("The connector eval needs STAGING_MCP_URL to start with https://.");
  }
  const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const testCase of connectorCases) {
    const tool = toolsByName.get(testCase.expected.tool);
    if (!tool) {
      throw new Error(
        `Connector case ${testCase.id} expects tool "${testCase.expected.tool}", which is not in the staging server's tools/list.`,
      );
    }
    if (!tool.readOnlyHint) {
      throw new Error(
        `Connector case ${testCase.id} expects tool "${testCase.expected.tool}", which is not marked read-only (annotations.readOnlyHint === true) on the staging server, so the connector run will not expose it.`,
      );
    }
  }
  const readOnlyTools = tools.filter((tool) => tool.readOnlyHint);
  if (readOnlyTools.length === 0) {
    throw new Error(
      "The staging server exposes no read-only tools (annotations.readOnlyHint === true), so the connector eval has nothing to enable.",
    );
  }
  const configs: Record<string, { enabled: boolean }> = {};
  for (const tool of readOnlyTools) configs[tool.name] = { enabled: true };
  return {
    toolset: {
      type: "mcp_toolset",
      mcp_server_name: "stockroom-eval",
      default_config: { enabled: false },
      configs,
    },
    servers: [
      {
        type: "url",
        url: stagingUrl,
        name: "stockroom-eval",
        authorization_token: accessToken,
      },
    ],
  };
}

function summarizeContent(content: unknown, limit: number): string {
  let text = "";
  if (typeof content === "string") {
    text = content.slice(0, limit * 4);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (isPlainObject(block) && typeof block.text === "string") {
        text += `${text ? " " : ""}${block.text}`;
      }
      if (text.length > limit * 4) {
        text = text.slice(0, limit * 4);
        break;
      }
    }
  } else if (isPlainObject(content) && typeof content.text === "string") {
    text = content.text.slice(0, limit * 4);
  }
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "tool reported an error with no text";
  return clean.length > limit ? `${clean.slice(0, limit)}...` : clean;
}

function evaluateConnector(
  testCase: PromptCase,
  response: Record<string, unknown>,
): ConnectorResult {
  const notes: string[] = [];
  const errors: string[] = [];
  const content = Array.isArray(response.content) ? response.content : [];

  let toolUseBlock: Record<string, unknown> | null = null;
  for (const block of content) {
    if (isPlainObject(block) && block.type === "mcp_tool_use") {
      toolUseBlock = block;
      break;
    }
  }

  let actualTool: string | null = null;
  let actualInput: unknown = null;
  let serverName: string | null = null;
  let toolOk = false;
  let argsOk = false;
  let resultOk = false;
  let toolError = false;
  let toolErrorDetail: string | null = null;

  if (toolUseBlock) {
    actualTool = typeof toolUseBlock.name === "string" ? toolUseBlock.name : null;
    actualInput = toolUseBlock.input ?? null;
    serverName = typeof toolUseBlock.server_name === "string" ? toolUseBlock.server_name : null;
    const useId = typeof toolUseBlock.id === "string" ? toolUseBlock.id : null;
    if (actualTool === null) errors.push("mcp_tool_use block had no tool name");

    const expectedTool = testCase.expected.tool;
    toolOk = actualTool !== null && actualTool === expectedTool;
    if (!toolOk) {
      notes.push(
        `tool mismatch: expected "${expectedTool}", got ${actualTool === null ? "(none)" : `"${actualTool}"`}`,
      );
    }

    const match = matchPattern(testCase.expected.args, actualInput);
    argsOk = match.ok;
    if (!match.ok) {
      notes.push(
        `arguments mismatch at ${match.path === "" ? "(root)" : match.path}: ${match.reason}`,
      );
    }

    let resultBlock: Record<string, unknown> | null = null;
    for (const block of content) {
      if (!isPlainObject(block) || block.type !== "mcp_tool_result") continue;
      const blockUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : null;
      if (useId === null || blockUseId === useId) {
        resultBlock = block;
        break;
      }
    }
    if (!resultBlock) {
      errors.push("no matching mcp_tool_result block was returned");
    } else if (resultBlock.is_error === true) {
      toolError = true;
      toolErrorDetail = summarizeContent(resultBlock.content, 200);
      errors.push(`tool error: ${toolErrorDetail}`);
    } else {
      resultOk = true;
    }
  } else {
    errors.push("no mcp_tool_use");
  }

  return {
    id: testCase.id,
    persona: testCase.persona,
    prompt: testCase.prompt,
    expected: {
      tool: testCase.expected.tool,
      args: testCase.expected.args,
      widget: testCase.expected.widget,
    },
    actual: { tool: actualTool, input: actualInput, serverName },
    expectedWidget: testCase.expected.widget,
    widget: "checked in manual pass",
    widgetChecked: "manual",
    toolOk,
    argsOk,
    resultOk,
    toolError,
    toolErrorDetail,
    ok: toolOk && argsOk && resultOk && !toolError,
    notes,
    errors,
  };
}

function formatChoiceLine(result: ChoiceResult): string {
  if (result.ok) {
    return `PASS ${result.id} ${result.expected.tool} (args match; widget: ${result.actualWidget ?? "none"})`;
  }
  const details = [...result.errors, ...result.notes].join("; ");
  return `FAIL ${result.id} ${result.expected.tool}: ${details || "did not match"}`;
}

function formatConnectorLine(result: ConnectorResult): string {
  if (result.ok) {
    return `PASS ${result.id} ${result.expected.tool}${result.notes.length > 0 ? ` (${result.notes.join("; ")})` : ""}`;
  }
  const details = [...result.errors, ...result.notes].join("; ");
  return `FAIL ${result.id} ${result.expected.tool}: ${details || "did not match"}`;
}

async function runChoice(
  cases: PromptCase[],
  tools: StagingTool[],
  env: LiveEnv,
): Promise<ChoiceSection> {
  const runAt = new Date().toISOString();
  const choiceTools = buildChoiceTools(tools);
  const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
  const results: ChoiceResult[] = [];

  for (const testCase of cases) {
    const body: Record<string, unknown> = {
      model: env.model,
      max_tokens: 2048,
      system: CHOICE_SYSTEM_PROMPT,
      tools: choiceTools,
      tool_choice: { type: "any" },
      messages: [{ role: "user", content: testCase.prompt }],
    };
    const response = await postAnthropic(body, env.apiKey, undefined, 120_000);
    const result = evaluateChoice(testCase, response, toolsByName);
    results.push(result);
    console.log(formatChoiceLine(result));
  }

  return {
    runAt,
    model: env.model,
    total: results.length,
    passed: results.filter((result) => result.ok).length,
    results,
  };
}

async function runConnector(
  cases: PromptCase[],
  setup: ConnectorSetup,
  env: LiveEnv,
): Promise<ConnectorSection> {
  const runAt = new Date().toISOString();
  const results: ConnectorResult[] = [];

  for (const testCase of cases) {
    const body: Record<string, unknown> = {
      model: env.model,
      max_tokens: 2048,
      system: CONNECTOR_SYSTEM_PROMPT,
      mcp_servers: setup.servers,
      tools: [setup.toolset],
      messages: [{ role: "user", content: testCase.prompt }],
    };
    const response = await postAnthropic(body, env.apiKey, MCP_CONNECTOR_BETA, 180_000);
    const result = evaluateConnector(testCase, response);
    results.push(result);
    console.log(formatConnectorLine(result));
  }

  return {
    runAt,
    model: env.model,
    total: results.length,
    passed: results.filter((result) => result.ok).length,
    results,
  };
}

let resultsState: ResultsState | null = null;

async function loadExistingResults(): Promise<ResultsState> {
  let raw: string;
  try {
    raw = await readFile(resultsJsonPath, "utf8");
  } catch (error) {
    if (isEnoent(error)) return { generatedAt: "", model: "" };
    throw new Error(`Could not read evals/results.json: ${errorMessage(error)}`);
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) throw new Error("top level is not an object");
    const state: ResultsState = {
      generatedAt: typeof parsed.generatedAt === "string" ? parsed.generatedAt : "",
      model: typeof parsed.model === "string" ? parsed.model : "",
    };
    if (parsed.choice !== undefined) {
      if (!isPlainObject(parsed.choice) || !Array.isArray(parsed.choice.results)) {
        throw new Error("choice section is malformed");
      }
      state.choice = parsed.choice as unknown as ChoiceSection;
    }
    if (parsed.connector !== undefined) {
      if (!isPlainObject(parsed.connector) || !Array.isArray(parsed.connector.results)) {
        throw new Error("connector section is malformed");
      }
      state.connector = parsed.connector as unknown as ConnectorSection;
    }
    return state;
  } catch {
    console.warn(
      "Warning: existing evals/results.json is not valid JSON or has an unexpected shape; ignoring it and starting fresh.",
    );
    return { generatedAt: "", model: "" };
  }
}

async function saveResults(
  mode: "choice" | "connector",
  section: ChoiceSection | ConnectorSection,
  model: string,
): Promise<void> {
  if (resultsState === null) resultsState = await loadExistingResults();
  const next: ResultsState = {
    generatedAt: new Date().toISOString(),
    model,
  };
  const choice = mode === "choice" ? (section as ChoiceSection) : resultsState.choice;
  const connector =
    mode === "connector" ? (section as ConnectorSection) : resultsState.connector;
  if (choice) next.choice = choice;
  if (connector) next.connector = connector;
  resultsState = next;
  await mkdir(evalsDir, { recursive: true });
  await writeFile(resultsJsonPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await writeFile(resultsMdPath, renderMarkdown(next), "utf8");
}

function escapeCell(value: string): string {
  return value.replace(/\r?\n|\r/g, " ").replace(/\|/g, "\\|");
}

function codeCell(value: string): string {
  return escapeCell(`\`${value.replace(/`/g, "'")}\``);
}

function truncateText(value: string, limit: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, Math.max(1, limit - 3)).trimEnd()}...`;
}

function formatJson(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  try {
    const json = JSON.stringify(value);
    return json === undefined ? fallback : json;
  } catch {
    return String(value);
  }
}

function appendFailures(
  lines: string[],
  results: Array<{
    id: string;
    expected: { tool: string };
    ok: boolean;
    errors: string[];
    notes: string[];
  }>,
): void {
  const failed = results.filter((result) => !result.ok);
  if (failed.length === 0) return;
  lines.push("**Failures**", "");
  for (const result of failed) {
    const details = [...result.errors, ...result.notes]
      .map((text) => text.replace(/\s+/g, " ").trim())
      .filter((text) => text.length > 0)
      .join("; ");
    lines.push(
      `- **${result.id}** (expected \`${result.expected.tool}\`): ${details || "did not match"}`,
    );
  }
  lines.push("");
}

function renderChoiceSection(
  lines: string[],
  section: ChoiceSection,
  fallbackModel: string,
): void {
  lines.push("## Choice-only eval", "");
  lines.push(
    `**Passed ${section.passed} of ${section.total}** (run at \`${section.runAt || "unknown"}\` ` +
      `with model \`${section.model || fallbackModel || "unknown"}\`).`,
    "",
  );
  lines.push(
    "| ID | Persona | Prompt | Expected tool | Actual tool | Expected args | Actual args | Widget (declared) | Result |",
  );
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const result of section.results) {
    const cells = [
      escapeCell(result.id),
      escapeCell(result.persona),
      escapeCell(truncateText(result.prompt, 140)),
      codeCell(result.expected.tool),
      result.actual.tool === null ? "(none)" : codeCell(result.actual.tool),
      codeCell(formatJson(result.expected.args, "(none)")),
      codeCell(formatJson(result.actual.input, "(none)")),
      result.actualWidget === null ? "(none)" : codeCell(result.actualWidget),
      result.ok ? "PASS" : "FAIL",
    ];
    lines.push(`| ${cells.join(" | ")} |`);
  }
  lines.push("");
  appendFailures(lines, section.results);
}

function renderConnectorSection(
  lines: string[],
  section: ConnectorSection,
  fallbackModel: string,
): void {
  lines.push("## Connector eval", "");
  lines.push(
    `**Passed ${section.passed} of ${section.total}** (run at \`${section.runAt || "unknown"}\` ` +
      `with model \`${section.model || fallbackModel || "unknown"}\`). ` +
      "Widgets are not returned by the MCP connector; check them in the manual pass.",
    "",
  );
  lines.push(
    "| ID | Persona | Prompt | Expected tool | Actual tool | Expected args | Actual args | Tool error | Result |",
  );
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const result of section.results) {
    let toolErrorCell = "no";
    if (result.toolError) {
      toolErrorCell = result.toolErrorDetail
        ? `yes: ${truncateText(result.toolErrorDetail, 120)}`
        : "yes";
    }
    const cells = [
      escapeCell(result.id),
      escapeCell(result.persona),
      escapeCell(truncateText(result.prompt, 140)),
      codeCell(result.expected.tool),
      result.actual.tool === null ? "(none)" : codeCell(result.actual.tool),
      codeCell(formatJson(result.expected.args, "(none)")),
      codeCell(formatJson(result.actual.input, "(none)")),
      escapeCell(toolErrorCell),
      result.ok ? "PASS" : "FAIL",
    ];
    lines.push(`| ${cells.join(" | ")} |`);
  }
  lines.push("");
  appendFailures(lines, section.results);
}

function renderMarkdown(state: ResultsState): string {
  const lines: string[] = [];
  lines.push("# Stockroom MCP eval results", "");
  lines.push(
    `Last updated at \`${state.generatedAt || "unknown"}\` (latest run used model \`${state.model || "unknown"}\`).`,
    "",
  );
  lines.push(
    "The prompts and expected answers live in `evals/prompts.json`; full per-case details are in `evals/results.json`.",
    "",
  );
  lines.push(
    "- **Choice-only:** the model is asked to choose one tool and its arguments from the staging server's `tools/list`; nothing is run. The widget column compares the staging server's declared `_meta.ui.resourceUri` mapping with the expected widget.",
  );
  lines.push(
    "- **Connector:** the MCP connector runs read-only tools for real and returns no widgets, so widgets are checked in the manual pass (`evals/manual-pass.md`).",
    "",
  );
  if (state.choice) {
    renderChoiceSection(lines, state.choice, state.model);
  } else {
    lines.push(
      "> The choice-only eval has not been run yet. Run `npm run evals -- --choice` to add it.",
      "",
    );
  }
  if (state.connector) {
    renderConnectorSection(lines, state.connector, state.model);
  } else {
    lines.push(
      "> The connector eval has not been run yet. Run `npm run evals -- --connector` to add it.",
      "",
    );
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (options.validate) {
    if (options.choice || options.connector || options.cases !== null) {
      throw new Error(
        "--validate is offline only; do not combine it with --choice, --connector or --case.",
      );
    }
    const file = await loadPrompts();
    const connectorCount = file.cases.filter((item) => item.connector).length;
    const widgetCount = file.cases.filter((item) => item.expected.widget !== null).length;
    console.log(
      `OK evals/prompts.json: version ${file.version}, ${file.cases.length} cases ` +
        `(${connectorCount} connector, ${widgetCount} with an expected widget).`,
    );
    return;
  }

  const anyModeFlag = options.choice || options.connector;
  const wantChoice = !anyModeFlag || options.choice;
  const wantConnector = !anyModeFlag || options.connector;

  const prompts = await loadPrompts();
  let selected = prompts.cases;
  if (options.cases !== null) {
    const known = new Map(prompts.cases.map((item) => [item.id, item]));
    const unknown = options.cases.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new Error(
        `Unknown case ID${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}. Valid IDs are P01 to P30.`,
      );
    }
    const wanted = new Set(options.cases);
    selected = prompts.cases.filter((item) => wanted.has(item.id));
  }
  const connectorCases = selected.filter((item) => item.connector);

  // Asking for --connector when none of the selected cases are connector cases
  // would otherwise skip the whole run and exit 0, which looks like a pass.
  if (options.connector && connectorCases.length === 0) {
    throw new Error(
      "None of the selected cases are connector cases (only P01 to P10 have connector: true), so there is nothing to run with --connector. " +
        "Remove --case or choose a connector case.",
    );
  }

  const env = readLiveEnv();
  console.log("Loading tools/list from the staging server...");
  const tools = await fetchStagingTools(env.stagingUrl, env.accessToken);
  console.log(
    `Staging server exposes ${tools.length} tool(s), ${tools.filter((tool) => tool.readOnlyHint).length} marked read-only.`,
  );

  // Validate the connector preflight before any Anthropic call or results write.
  let connectorSetup: ConnectorSetup | null = null;
  if (wantConnector) {
    if (connectorCases.length === 0) {
      console.log("No connector cases selected; skipping the connector eval.");
    } else {
      connectorSetup = buildConnectorSetup(
        connectorCases,
        tools,
        env.stagingUrl,
        env.accessToken,
      );
      console.log(
        `Connector eval will expose only the ${tools.filter((tool) => tool.readOnlyHint).length} read-only tool(s) for ${connectorCases.length} case(s).`,
      );
    }
  }

  let choiceSection: ChoiceSection | null = null;
  let connectorSection: ConnectorSection | null = null;
  let failures = 0;

  if (wantChoice) {
    console.log(`Choice-only eval: ${selected.length} case(s) with ${env.model}`);
    choiceSection = await runChoice(selected, tools, env);
    await saveResults("choice", choiceSection, env.model);
    failures += choiceSection.total - choiceSection.passed;
  }
  if (wantConnector && connectorSetup !== null) {
    console.log(
      `Connector eval: ${connectorCases.length} case(s) with ${env.model} (widgets checked in manual pass)`,
    );
    connectorSection = await runConnector(connectorCases, connectorSetup, env);
    await saveResults("connector", connectorSection, env.model);
    failures += connectorSection.total - connectorSection.passed;
  }

  console.log("");
  if (choiceSection) {
    console.log(`Choice-only: ${choiceSection.passed}/${choiceSection.total} passed`);
  }
  if (connectorSection) {
    console.log(`Connector: ${connectorSection.passed}/${connectorSection.total} passed`);
  }
  if (choiceSection || connectorSection) {
    console.log("Wrote evals/results.json and evals/results.md");
  } else {
    console.log("Nothing ran; no result files were written.");
  }
  if (failures > 0) {
    console.error(`${failures} case(s) failed.`);
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  console.error(`Error: ${errorMessage(error)}`);
  process.exitCode = 1;
}
