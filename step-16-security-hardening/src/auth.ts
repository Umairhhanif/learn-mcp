import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./db/schema";
import { authPlugins } from "./auth-plugins";

const db = drizzle(env.AUTH_DB, { schema });

// In the Worker these come from bindings. The Better Auth CLI runs in Node
// (to generate the D1 schema), where the same values come from process.env.
export const baseURL =
  env.BETTER_AUTH_URL ?? process.env.BETTER_AUTH_URL;
if (!baseURL) throw new Error("BETTER_AUTH_URL is not set");
// Secrets are exposed on process.env in Workers (nodejs_compat), and are not
// part of the generated Env type, so they are read from there.
const secret = process.env.BETTER_AUTH_SECRET;
if (!secret) throw new Error("BETTER_AUTH_SECRET is not set");

// The protected resource is this Worker's own /mcp endpoint. Access tokens are
// audience-bound to it, so a token minted for another server is refused.
const resource = `${baseURL}/mcp`;
export const MCP_RESOURCE = resource;

// The token issuer: Better Auth serves its API under /api/auth, unless
// BETTER_AUTH_URL already carries a path.
const basePath = new URL(baseURL).pathname.replace(/\/+$/, "") || "/";
export const MCP_ISSUER =
  basePath === "/" ? `${baseURL.replace(/\/+$/, "")}/api/auth` : baseURL;

export const auth = betterAuth({
  baseURL,
  secret,
  // OIDC discovery fetches the identity provider's origin, so only origins
  // you explicitly trust (set in the environment) are allowed besides ours.
  trustedOrigins: (process.env.SSO_TRUSTED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  database: drizzleAdapter(db, { provider: "sqlite", schema }),
  // The MCP plugin uses the JWT plugin for signing, but not its own /token
  // endpoint: OAuth tokens are issued by the MCP (OAuth provider) plugin.
  disabledPaths: ["/token"],
  emailAndPassword: { enabled: true },
  advanced: {
    // Workers does not forward X-Forwarded-For, so rate limiting needs this.
    ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
  },
  plugins: authPlugins({
    resource,
    postLogin: {
      page: "/select-company",
      // Ask for a company only when the session has none that the user still
      // belongs to, or when there is more than one to choose from.
      shouldRedirect: async ({ session, isContinuation }) => {
        const memberships = await db
          .select({ organizationId: schema.member.organizationId })
          .from(schema.member)
          .where(eq(schema.member.userId, session.userId));
        if (memberships.length === 0) return true;
        const activeIsMember = memberships.some(
          (m) => m.organizationId === session.activeOrganizationId,
        );
        if (!activeIsMember) return true;
        return !isContinuation && memberships.length > 1;
      },
      // The consent is stored per company, and becomes the token's org_id.
      consentReferenceId: ({ session }) =>
        (session.activeOrganizationId as string | undefined) ?? undefined,
    },
  }),
  databaseHooks: {
    user: {
      create: {
        // A user's first sign-in creates their personal company. Later steps
        // add invitations, so a user can belong to more than one company.
        after: async (user) => {
          const existing = await db
            .select({ id: schema.member.id })
            .from(schema.member)
            .where(eq(schema.member.userId, user.id))
            .limit(1);
          if (existing.length > 0) return;

          const organizationId = crypto.randomUUID();
          const now = new Date();
          await db.insert(schema.organization).values({
            id: organizationId,
            name: `${user.name}'s company`,
            slug: `personal-${organizationId}`,
            createdAt: now,
          });
          await db.insert(schema.member).values({
            id: crypto.randomUUID(),
            organizationId,
            userId: user.id,
            role: "owner",
            createdAt: now,
          });
        },
      },
    },
    session: {
      create: {
        // The company a session starts in. A user with several companies
        // picks one on the select-company page before the token is issued.
        before: async (session) => {
          const [firstMembership] = await db
            .select({ organizationId: schema.member.organizationId })
            .from(schema.member)
            .where(eq(schema.member.userId, session.userId))
            .limit(1);
          return {
            data: {
              ...session,
              activeOrganizationId: firstMembership?.organizationId ?? null,
            },
          };
        },
      },
    },
  },
});

export type Auth = typeof auth;
