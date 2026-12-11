import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { z } from "zod";
import { auth, MCP_RESOURCE } from "./auth";
import {
  answerBusinessQuestion,
  AnswerBusinessQuestionInputSchema,
  AnswerBusinessQuestionOutputSchema,
  compareDesigns,
  CompareDesignsInputSchema,
  CompareDesignsOutputSchema,
  createOrder,
  CreateOrderInputSchema,
  CreateOrderOutputSchema,
  describeSchema,
  DescribeSchemaOutputSchema,
  getSalesSummary,
  GetSalesSummaryInputSchema,
  GetSalesSummaryOutputSchema,
  listOrders,
  ListOrdersInputSchema,
  ListOrdersOutputSchema,
  OrderInputError,
} from "./db/sales";
import {
  html,
  consentPage,
  messagePage,
  selectCompanyPage,
  signInPage,
} from "./pages";
import {
  isCompanyAdmin,
  listCompanies,
  listCompanyMembers,
  resolveTenant,
  tenantFrom,
  type Tenant,
} from "./tenant";

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

// A tool error the model can act on: it says what failed and what to try next,
// and it is returned as a result instead of thrown out of the tool.
function toolError(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true as const };
}

// Build a fresh server for every request. The handler calls this factory
// per request, so nothing about a request is ever kept in module scope.
// Exported so tests can drive the tool surface in memory, without OAuth.
export function createServer(tenant: Tenant) {
  const server = new McpServer(
    { name: "learn-mcp-step-06", version: "0.1.0" },
    {
      capabilities: {},
      instructions:
        "Stockroom's sales database for one company per connection. Use describe_schema to learn tables and keys, answer_business_question for ten named company-scoped reports, compare_designs to compare flat and normalized data, list_orders to page through orders, get_sales_summary for capped totals, and create_order to record a new order. No tool accepts SQL or a company id. Admins can call list_company_members.",
    },
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales schema",
      description:
        "List sales tables, columns, types, primary keys and foreign keys. Returns no sample rows and accepts no SQL.",
      inputSchema: z.object({}).strict(),
      outputSchema: DescribeSchemaOutputSchema,
      annotations: { title: "Describe sales schema", readOnlyHint: true },
    },
    async () => {
      try {
        const schema = await describeSchema();
        // Some clients show only the text content, not structuredContent, so
        // the summary repeats the schema compactly instead of just a count.
        const lines = schema.tables.map((table) => {
          const columns = table.columns
            .map((c) => `${c.name} ${c.type}${c.nullable ? "" : " NOT NULL"}`)
            .join(", ");
          const pk = table.primaryKeys.map((k) => k.definition).join("; ");
          const fk = table.foreignKeys.map((k) => k.definition).join("; ");
          return `${table.name}(${columns})${pk ? ` PK ${pk}` : ""}${fk ? ` FK ${fk}` : ""}`;
        });
        return {
          content: [
            {
              type: "text",
              text: `${schema.tables.length} sales tables:\n${lines.join("\n")}`,
            },
          ],
          structuredContent: schema,
        };
      } catch (error) {
        return toolError(`Could not read schema (${messageOf(error)}). Check DATABASE_URL and migrations.`);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer business question",
      description:
        "Run a named reviewed query for this company. Questions: monthly_revenue, top_products, best_customers, revenue_by_category, average_order_value, orders_per_month, best_month, repeat_customers, sales_by_city, price_vs_sale_totals. Optional inclusive period has from/to dates. No SQL, org_id or user id can be supplied.",
      inputSchema: AnswerBusinessQuestionInputSchema,
      outputSchema: AnswerBusinessQuestionOutputSchema,
      annotations: { title: "Answer business question", readOnlyHint: true },
    },
    async ({ question, period }) => {
      try {
        const rows = await answerBusinessQuestion(tenant.orgId, question, period);
        // Some clients show only the text content, not structuredContent, so
        // the summary carries the actual rows (capped; the rest stay in
        // structuredContent) instead of just a count.
        const SHOWN = 20;
        const lines = rows.slice(0, SHOWN).map((row) => JSON.stringify(row));
        const more =
          rows.length > SHOWN
            ? `\n… ${rows.length - SHOWN} more row(s) in structuredContent.`
            : "";
        return {
          content: [
            {
              type: "text",
              text:
                rows.length === 0
                  ? `0 rows for ${question}: this company has no matching sales data.`
                  : `${rows.length} row(s) for ${question}:\n${lines.join("\n")}${more}`,
            },
          ],
          structuredContent: { question, period, rows },
        };
      } catch (error) {
        return toolError(`Could not answer ${question} (${messageOf(error)}). Check DATABASE_URL, migrations, period and question; try again.`);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat and normalized designs",
      description:
        "Run one named question against flat sales staging data and normalized company-scoped tables; report matching rows, unique rows, differences and anomalies. No SQL can be supplied.",
      inputSchema: CompareDesignsInputSchema,
      outputSchema: CompareDesignsOutputSchema,
      annotations: { title: "Compare flat and normalized designs", readOnlyHint: true },
    },
    async ({ question, period }) => {
      try {
        const comparison = await compareDesigns(tenant.orgId, question, period);
        return {
          content: [
            {
              type: "text",
              text: comparison.matches
                ? `${question}: flat and normalized results match (${comparison.normalizedDesign.length} row(s) each).`
                : `${question}: results differ. flat-only ${comparison.differences[0]?.flatOnly.length ?? 0} row(s), normalized-only ${comparison.differences[0]?.normalizedOnly.length ?? 0} row(s); inspect anomalies in structuredContent.`,
            },
          ],
          structuredContent: comparison,
        };
      } catch (error) {
        return toolError(`Could not compare ${question} (${messageOf(error)}). Check migrations and DATABASE_URL; try again.`);
      }
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Page through this company's orders, newest first. Optional filters: an inclusive date range (from, to), customerId and productId. Pass the nextCursor from the previous page as cursor to continue. Returns at most 100 orders per call.",
      inputSchema: ListOrdersInputSchema,
      outputSchema: ListOrdersOutputSchema,
      annotations: { title: "List orders", readOnlyHint: true },
    },
    async (input) => {
      try {
        const page = await listOrders(tenant.orgId, input);
        // Some clients show only the text content, not structuredContent, so
        // the text carries the rows and the cursor too, capped to stay small.
        const SHOWN = 20;
        const lines = page.orders
          .slice(0, SHOWN)
          .map((row) => JSON.stringify(row));
        const more =
          page.orders.length > SHOWN
            ? `\n… ${page.orders.length - SHOWN} more order(s) in structuredContent.`
            : "";
        return {
          content: [
            {
              type: "text",
              text:
                page.orders.length === 0
                  ? "No orders match these filters."
                  : `${page.orders.length} order(s):\n${lines.join("\n")}${more}\nnextCursor: ${page.nextCursor ?? "none (last page)"}`,
            },
          ],
          structuredContent: page,
        };
      } catch (error) {
        return toolError(
          `Could not list orders (${messageOf(error)}). Check the filters and try again.`,
        );
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get sales summary",
      description:
        "Totals for this company only, grouped by month, product or customer, optionally within an inclusive date range. Capped to fit a model's context; use list_orders or answer_business_question for detail.",
      inputSchema: GetSalesSummaryInputSchema,
      outputSchema: GetSalesSummaryOutputSchema,
      annotations: { title: "Get sales summary", readOnlyHint: true },
    },
    async ({ groupBy, period }) => {
      try {
        const summary = await getSalesSummary(tenant.orgId, { groupBy, period });
        // Same reason as list_orders: the text must stand on its own.
        const SHOWN = 20;
        const lines = summary.rows
          .slice(0, SHOWN)
          .map((row) => JSON.stringify(row));
        const more =
          summary.rows.length > SHOWN
            ? `\n… ${summary.rows.length - SHOWN} more row(s) in structuredContent.`
            : "";
        return {
          content: [
            {
              type: "text",
              text:
                summary.rows.length === 0
                  ? `No sales data to summarize by ${groupBy}.`
                  : `Totals by ${groupBy}:\n${lines.join("\n")}${more}`,
            },
          ],
          structuredContent: summary,
        };
      } catch (error) {
        return toolError(
          `Could not summarize by ${groupBy} (${messageOf(error)}). Check the period and try again.`,
        );
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create order",
      description:
        "Record one order and its lines for this company in a single transaction: either the order and every line are saved, or nothing is. Unit prices are copied from the current catalog, and the customer and products must already exist in this company.",
      inputSchema: CreateOrderInputSchema,
      outputSchema: CreateOrderOutputSchema,
      annotations: {
        title: "Create order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async (input) => {
      try {
        const order = await createOrder(tenant.orgId, input);
        return {
          content: [
            {
              type: "text",
              text: `Created order ${order.orderId} for ${order.customerId} on ${order.orderDate}, total ${order.total}.`,
            },
          ],
          structuredContent: order,
        };
      } catch (error) {
        // A validation problem is the model's to fix; anything else is ours.
        return toolError(
          error instanceof OrderInputError
            ? error.message
            : `Could not create the order (${messageOf(error)}). Nothing was saved; try again.`,
        );
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in your company with their roles. Admin only: a member who calls it gets an error explaining that an admin must do it.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.string(),
          }),
        ),
      }),
      annotations: { title: "List company members", readOnlyHint: true },
    },
    async () => {
      // Hiding a tool from a list is not a permission check: the role is
      // checked here, on every call.
      if (!isCompanyAdmin(tenant)) {
        return toolError(
          `Only a company admin can list members. Your role is "${tenant.role}"; ask an admin in your company to do this.`,
        );
      }
      const members = await listCompanyMembers(tenant.orgId);
      return {
        content: [
          {
            type: "text",
            text: `${members.length} member${members.length === 1 ? "" : "s"} in your company.`,
          },
        ],
        structuredContent: { members },
      };
    },
  );

  return server;
}

// Create the handler once at module level. It holds only the stateless
// factory above; each request gets its own new McpServer from the factory.
const handler = createMcpHandler((context) =>
  createServer(tenantFrom(context.authInfo)),
);

// A refusal for a caller who passed token checks but has no company, or is no
// longer a member of the one in the token. It is an ordinary 403: granting a
// new scope would not fix it.
function forbidden(message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32003, message } },
    { status: 403 },
  );
}

// Everything behind /mcp: verify the bearer token, resolve the company and the
// user's current role from D1, then hand the request to the MCP handler.
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const userId = typeof claims.sub === "string" ? claims.sub : "";
    const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
    if (!userId || !orgId) {
      return forbidden(
        "This token is not tied to a company. Reconnect and choose one.",
      );
    }
    const tenant = await resolveTenant(orgId, userId);
    if (!tenant) {
      return forbidden("You are no longer a member of this company.");
    }
    const authInfo: AuthInfo = {
      token: (request.headers.get("authorization") ?? "").replace(
        /^Bearer\s+/i,
        "",
      ),
      clientId:
        typeof claims.azp === "string"
          ? claims.azp
          : typeof claims.client_id === "string"
            ? claims.client_id
            : "",
      scopes:
        typeof claims.scope === "string"
          ? claims.scope.split(" ").filter(Boolean)
          : [],
      expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
      resource: typeof claims.aud === "string" ? new URL(claims.aud) : undefined,
      extra: { tenant },
    };
    return handler.fetch(request, { authInfo });
  },
  { resource: MCP_RESOURCE },
);

// Keep only the signed OAuth parameters from a page URL, and verify them.
// Returning null means the link was changed or has expired.
async function verifiedOAuthQuery(url: URL): Promise<string | null> {
  const params = url.searchParams;
  const signed = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
  const query = new URLSearchParams(
    [...params].filter(([key]) => signed.has(key)),
  ).toString();
  const { secretConfig } = await auth.$context;
  const secret =
    typeof secretConfig === "string"
      ? secretConfig
      : (secretConfig.keys.get(secretConfig.currentVersion) ?? "");
  return (await verifyOAuthQueryParams(query, secret)) ? query : null;
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { location, "cache-control": "no-store" },
  });
}

// auth.api.* throws instead of returning a response, so an exception here would
// reach the browser as Cloudflare's generic "Worker threw exception" page (1101).
// Log the real cause for the operator and show the user a page they can act on.
function serverError(error: unknown): Response {
  console.error("OAuth page failed:", error);
  return html(
    messagePage(
      "Something went wrong",
      "Your sign-in could not be completed. Go back to your app and start again. If it keeps failing, ask the person who runs this server to check its logs.",
    ),
    500,
  );
}

// Our sign-in and consent pages post same-origin. Browsers send Origin on a
// cross-site POST, so a mismatch means another site is driving the form
// (CSRF). Requests without Origin (curl, older browsers) carry no session
// cookie from another site anyway, and Better Auth's own endpoints keep their
// own origin checks. Session cookies are SameSite=Lax, so a cross-site post
// would not carry a session regardless.
function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  const expected = new URL(request.url).origin;
  if (origin === null || origin === expected) return true;
  // Browsers never rewrite Origin, but accept harmless differences: trailing
  // slash, explicit default port, or host case. Nothing but scheme://host[:port]
  // is a valid Origin anyway.
  try {
    const value = new URL(origin.trim());
    if (
      value.origin === expected &&
      value.pathname === "/" &&
      !value.search &&
      !value.hash
    ) {
      return true;
    }
  } catch {
    // Not a URL at all - e.g. Origin: null - handled below.
  }
  // Some privacy settings send Origin: null. Fetch Metadata still truthfully
  // says whether this request came from our own page, and a cross-site page
  // cannot set it.
  return (
    origin === "null" &&
    request.headers.get("sec-fetch-site") === "same-origin"
  );
}

function crossOriginRefused(request: Request): Response {
  console.error("Cross-origin POST refused", {
    origin: request.headers.get("origin"),
    expectedOrigin: new URL(request.url).origin,
    secFetchSite: request.headers.get("sec-fetch-site"),
    referer: request.headers.get("referer"),
    url: request.url,
  });
  return new Response("Cross-origin request refused", { status: 403 });
}

// Sign in with email and password, then resume the OAuth flow. The Set-Cookie
// headers from sign-in must reach the browser, so they are copied onto the
// redirect that continues the flow.
async function handleSignIn(request: Request): Promise<Response> {
  if (!isSameOrigin(request)) return crossOriginRefused(request);
  const form = await request.formData();
  const oauthQuery = String(form.get("oauth_query") ?? "");
  const email = String(form.get("email") ?? "");
  const password = String(form.get("password") ?? "");
  const intent = String(form.get("intent") ?? "signin");
  const name = String(form.get("name") ?? "").trim() || email.split("@")[0];

  // Sign up signs the new user in as well, so both paths end with a session.
  const signIn =
    intent === "signup"
      ? await auth.api.signUpEmail({
          body: { email, password, name: name || "Stockroom user" },
          headers: request.headers,
          asResponse: true,
        })
      : await auth.api.signInEmail({
          body: { email, password },
          headers: request.headers,
          asResponse: true,
        });
  if (!signIn.ok) {
    return html(
      signInPage(
        oauthQuery,
        intent === "signup"
          ? "Could not create the account. It may already exist, or the password may be too short."
          : "Wrong email or password.",
      ),
      401,
    );
  }
  const setCookies = signIn.headers.getSetCookie();
  const cookie = setCookies.map((value) => value.split(";")[0]).join("; ");

  if (!oauthQuery) {
    const response = redirect("/");
    for (const value of setCookies) response.headers.append("set-cookie", value);
    return response;
  }
  const next = await auth.api.oauth2Continue({
    // This page is Better Auth's post-login page: the session exists now, so
    // the flow resumes in post-login mode. Without one of selected/created/
    // postLogin, oauth2Continue throws "Missing parameters".
    body: { postLogin: true, oauth_query: oauthQuery },
    headers: new Headers({ cookie }),
  });
  const response = redirect(next.url);
  for (const value of setCookies) response.headers.append("set-cookie", value);
  return response;
}

async function handleConsentPage(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = await verifiedOAuthQuery(url);
  if (!oauthQuery) {
    return html(
      messagePage(
        "Link expired",
        "This consent link is invalid or has expired. Start again from your app.",
      ),
      400,
    );
  }
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return redirect(`/sign-in?${oauthQuery}`);

  const params = new URLSearchParams(oauthQuery);
  const clientId = params.get("client_id");
  if (!clientId) {
    return html(messagePage("Bad request", "The request has no client."), 400);
  }
  const client = await auth.api.getOAuthClientPublic({
    query: { client_id: clientId },
    headers: request.headers,
  });
  const companies = await listCompanies(session.user.id);
  // The organization plugin adds this field, but it is not in the generic
  // session type inferred here.
  const active = (
    session.session as { activeOrganizationId?: string | null }
  ).activeOrganizationId;
  const company = companies.find((c) => c.id === active) ?? companies[0];
  if (!company) {
    return html(
      messagePage("No company", "Your account has no company yet."),
      400,
    );
  }
  const clientHost = clientId.startsWith("https://")
    ? new URL(clientId).host
    : clientId;

  // CSP form-action must let the response redirect go to the registered
  // return origin. Better Auth checks `redirect_uri` against the client's
  // registered URIs when it issues the code; this only opens the browser's
  // redirect check, it grants no new destination.
  let formActionOrigins: string[] = [];
  const redirectUri = params.get("redirect_uri");
  if (redirectUri) {
    try {
      const origin = new URL(redirectUri).origin;
      if (origin !== "null") formActionOrigins = [origin];
    } catch {
      // Better Auth rejects an unparseable redirect_uri itself.
    }
  }

  return html(
    consentPage({
      oauthQuery,
      clientName: client.client_name ?? clientHost,
      clientHost,
      scopes: (params.get("scope") ?? "").split(" ").filter(Boolean),
      companyName: company.name,
    }),
    200,
    { formActionOrigins },
  );
}

async function handleConsent(request: Request): Promise<Response> {
  if (!isSameOrigin(request)) return crossOriginRefused(request);
  const form = await request.formData();
  const oauthQuery = String(form.get("oauth_query") ?? "");
  const accept = form.get("accept") === "yes";
  const consent = await auth.api.oauth2Consent({
    body: { accept, oauth_query: oauthQuery },
    headers: request.headers,
  });
  if (!consent?.url) {
    return html(
      messagePage("Could not finish", "Please start again from your app."),
      400,
    );
  }
  return redirect(consent.url);
}

async function handleSelectCompanyPage(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = await verifiedOAuthQuery(url);
  if (!oauthQuery) {
    return html(
      messagePage(
        "Link expired",
        "This link is invalid or has expired. Start again from your app.",
      ),
      400,
    );
  }
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return redirect(`/sign-in?${oauthQuery}`);
  const companies = await listCompanies(session.user.id);
  if (companies.length === 0) {
    return html(
      messagePage("No company", "Your account has no company yet."),
      400,
    );
  }
  return html(
    selectCompanyPage({
      oauthQuery,
      companies,
      selectedId: (
        session.session as { activeOrganizationId?: string | null }
      ).activeOrganizationId,
    }),
  );
}

async function handleSelectCompany(request: Request): Promise<Response> {
  if (!isSameOrigin(request)) return crossOriginRefused(request);
  const form = await request.formData();
  const oauthQuery = String(form.get("oauth_query") ?? "");
  const organizationId = String(form.get("organizationId") ?? "");
  await auth.api.setActiveOrganization({
    body: { organizationId },
    headers: request.headers,
  });
  const next = await auth.api.oauth2Continue({
    body: { postLogin: true, oauth_query: oauthQuery },
    headers: request.headers,
  });
  return redirect(next.url);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);

    // Better Auth serves sign-in, OAuth endpoints and discovery under its
    // base path, and the well-known discovery documents at the origin root.
    // mcp() adds the RFC 9728 protected-resource metadata.
    if (
      url.pathname.startsWith("/api/auth/") ||
      url.pathname.startsWith("/.well-known/")
    ) {
      return auth.handler(request);
    }

    if (url.pathname === "/mcp") {
      return protectedMcp(request);
    }

    // The page handlers call auth.api.* directly, which throws on failure. A
    // thrown error would become Cloudflare's 1101 page, so every page route is
    // wrapped and the user gets a readable message instead.
    try {
      if (url.pathname === "/sign-in") {
        return request.method === "POST"
          ? await handleSignIn(request)
          : html(signInPage(url.search));
      }

      if (url.pathname === "/consent") {
        return request.method === "POST"
          ? await handleConsent(request)
          : await handleConsentPage(request);
      }

      if (url.pathname === "/select-company") {
        return request.method === "POST"
          ? await handleSelectCompany(request)
          : await handleSelectCompanyPage(request);
      }
    } catch (error) {
      return serverError(error);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
