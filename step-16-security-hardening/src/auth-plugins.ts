import { jwt, organization } from "better-auth/plugins";
import { sso } from "@better-auth/sso";
import { cimd } from "@better-auth/cimd";
import { mcp, type McpOptions } from "@better-auth/mcp";
import { fetchClientMetadataResource } from "./cimd-fetch";

// OAuth scopes this server asks for. Each tool names the one it needs, and the
// access token carries only what the user consented to. Kept here as one list
// so the authorization server allows the same names the tools check.
export const READ_SCOPE = "stockroom:read";
export const WRITE_SCOPE = "stockroom:write";
export const ADMIN_SCOPE = "stockroom:admin";
const SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  READ_SCOPE,
  WRITE_SCOPE,
  ADMIN_SCOPE,
];

// The one plugin list, shared by the Worker (src/auth.ts) and the CLI config
// (auth.cli.ts), so the generated D1 schema always matches what we run.
export function authPlugins({
  resource,
  postLogin,
}: {
  resource: string;
  // How a user picks the company a new token is for. Needed only where there
  // is a live request (the Worker), not when the CLI generates the schema.
  postLogin?: McpOptions["postLogin"];
}) {
  return [
    // Required by mcp(): it signs the ID and access tokens and exposes /jwks.
    jwt({ disableSettingJwtHeader: true }),
    // Companies (tenants), their members and roles.
    organization(),
    // Single sign-on with a company's own OIDC/SAML identity provider. A
    // provider registered with an organizationId signs its staff into that
    // company; provisioning gives them the member role unless getRole says
    // otherwise.
    sso({
      organizationProvisioning: { defaultRole: "member" },
    }),
    // OAuth 2.1 authorization server for MCP clients. It is the OAuth
    // provider itself: do not add oauthProvider() as well.
    mcp({
      resource,
      scopes: SCOPES,
      loginPage: "/sign-in",
      consentPage: "/consent",
      // Claude Desktop has no CIMD support yet, so let it register itself.
      // Each registration is public, but tokens still need the user's consent
      // and are bound to this resource; nothing is granted without sign-in.
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      // The company the consent was given for rides in the access token as
      // org_id, so tools never take a company ID from the model.
      customAccessTokenClaims: ({ referenceId }) =>
        referenceId ? { org_id: referenceId } : {},
      ...(postLogin ? { postLogin } : {}),
    }),
    // Client ID Metadata Documents: a client identifies itself with an HTTPS
    // URL, which we fetch and validate. DCR stays off unless a client needs it.
    cimd({
      fetchClientMetadataResource,
      metadataProfile: "mcp-2026-07-28",
    }),
  ];
}
