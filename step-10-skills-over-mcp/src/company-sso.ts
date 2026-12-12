import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { auth } from "./auth";
import * as schema from "./db/schema";

const db = drizzle(env.AUTH_DB, { schema });

export type CompanySsoProvider = {
  providerId: string;
  issuer: string;
  domain: string;
};

// The providers linked to one company. A provider with no organizationId is a
// step-4 style app-wide provider and is not shown here.
export async function listSsoProviders(
  orgId: string,
): Promise<CompanySsoProvider[]> {
  return db
    .select({
      providerId: schema.ssoProvider.providerId,
      issuer: schema.ssoProvider.issuer,
      domain: schema.ssoProvider.domain,
    })
    .from(schema.ssoProvider)
    .where(eq(schema.ssoProvider.organizationId, orgId));
}

// Link an OIDC provider to a company. Better Auth checks the caller's session
// and that they are an owner or admin of the organization; the page checks the
// same first so a member gets a clear refusal.
export async function registerCompanySso(input: {
  organizationId: string;
  providerId: string;
  issuer: string;
  domain: string;
  clientId: string;
  clientSecret: string;
  headers: Headers;
}): Promise<{ redirectURI?: string }> {
  return (await auth.api.registerSSOProvider({
    body: {
      providerId: input.providerId,
      issuer: input.issuer,
      domain: input.domain,
      organizationId: input.organizationId,
      oidcConfig: {
        clientId: input.clientId,
        clientSecret: input.clientSecret,
      },
    },
    headers: input.headers,
  })) as { redirectURI?: string };
}
