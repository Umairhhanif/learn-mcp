// The small HTML pages the OAuth flow needs. Better Auth sends the browser
// here with a signed query; each form passes it back untouched as oauth_query.

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 4rem auto; padding: 0 1rem; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin: 1rem 0 .25rem; }
  input, select, button { font: inherit; padding: .5rem; width: 100%; box-sizing: border-box; }
  button { margin-top: 1rem; cursor: pointer; }
  .error { color: #b00020; }
  .muted { opacity: .7; font-size: .9rem; }
</style>
</head>
<body>
${body}
</body>
</html>`;
}

export function signInPage(oauthQuery: string, error?: string): string {
  return layout(
    "Sign in",
    `<h1>Sign in to Stockroom</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/sign-in">
  <input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="email" required>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required>
  <label for="name">Name (only needed for a new account)</label>
  <input id="name" name="name" type="text" autocomplete="name">
  <button type="submit" name="intent" value="signin">Sign in</button>
  <button type="submit" name="intent" value="signup">Create account</button>
</form>
<h2>Company sign-in</h2>
<p class="muted">If your company uses single sign-on, enter your work email.</p>
<form method="post" action="/sign-in-sso">
  <input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
  <label for="sso-email">Work email</label>
  <input id="sso-email" name="email" type="email" autocomplete="email" required>
  <button type="submit">Continue with company SSO</button>
</form>`,
  );
}

export function companySsoPage(input: {
  companyName: string;
  providers: Array<{ providerId: string; issuer: string; domain: string }>;
  redirectUri?: string;
  error?: string;
}): string {
  const list = input.providers.length
    ? `<ul>${input.providers
        .map(
          (provider) =>
            `<li><code>${escapeHtml(provider.providerId)}</code> for ${escapeHtml(provider.domain)} (${escapeHtml(provider.issuer)})</li>`,
        )
        .join("")}</ul>`
    : `<p class="muted">No identity provider is linked to this company yet.</p>`;
  return layout(
    "Company sign-in",
    `<h1>Single sign-on for ${escapeHtml(input.companyName)}</h1>
${input.error ? `<p class="error">${escapeHtml(input.error)}</p>` : ""}
${list}
${input.redirectUri ? `<p>Give your identity provider this redirect URI: <code>${escapeHtml(input.redirectUri)}</code></p>` : ""}
<form method="post" action="/company/sso">
  <label for="providerId">Provider ID</label>
  <input id="providerId" name="providerId" required>
  <label for="issuer">Issuer URL (the identity provider's OIDC issuer)</label>
  <input id="issuer" name="issuer" type="url" required>
  <label for="domain">Email domain (for example example.com)</label>
  <input id="domain" name="domain" required>
  <label for="clientId">Client ID</label>
  <input id="clientId" name="clientId" required>
  <label for="clientSecret">Client secret</label>
  <input id="clientSecret" name="clientSecret" type="password" required>
  <button type="submit">Link provider to this company</button>
</form>`,
  );
}

export function companyOptions(
  companies: Array<{ id: string; name: string }>,
  selectedId?: string | null,
): string {
  return companies
    .map(
      (company) =>
        `<option value="${escapeHtml(company.id)}"${company.id === selectedId ? " selected" : ""}>${escapeHtml(company.name)}</option>`,
    )
    .join("");
}

export function consentPage(input: {
  oauthQuery: string;
  clientName: string;
  clientHost: string;
  scopes: string[];
  companyName: string;
}): string {
  return layout(
    "Allow access",
    `<h1>Allow ${escapeHtml(input.clientName)}?</h1>
<p><strong>${escapeHtml(input.clientName)}</strong> (${escapeHtml(input.clientHost)}) wants to use your Stockroom sales data.</p>
<p class="muted">You will connect as <strong>${escapeHtml(input.companyName)}</strong>. <a href="/select-company?${escapeHtml(input.oauthQuery)}">Choose another company</a> before continuing.</p>
<p>It is asking for: ${input.scopes.map((s) => `<code>${escapeHtml(s)}</code>`).join(", ") || "no extra scopes"}</p>
<form method="post" action="/consent">
  <input type="hidden" name="oauth_query" value="${escapeHtml(input.oauthQuery)}">
  <button type="submit" name="accept" value="yes">Allow</button>
  <button type="submit" name="accept" value="no">Deny</button>
</form>`,
  );
}

export function selectCompanyPage(input: {
  oauthQuery: string;
  companies: Array<{ id: string; name: string }>;
  selectedId?: string | null;
}): string {
  return layout(
    "Choose a company",
    `<h1>Choose a company</h1>
<p class="muted">The connector will see only this company's data.</p>
<form method="post" action="/select-company">
  <input type="hidden" name="oauth_query" value="${escapeHtml(input.oauthQuery)}">
  <label for="organizationId">Company</label>
  <select id="organizationId" name="organizationId">
    ${companyOptions(input.companies, input.selectedId)}
  </select>
  <button type="submit">Continue</button>
</form>`,
  );
}

export function messagePage(title: string, message: string): string {
  return layout(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}

export function acceptInvitationPage(input: {
  invitationId: string;
  companyName: string;
  invitedEmail: string;
  signedInEmail: string;
  matches: boolean;
  error?: string;
}): string {
  const mismatch = input.matches
    ? ""
    : `<p class="error">This invitation is for ${escapeHtml(input.invitedEmail)}, but you are signed in as ${escapeHtml(input.signedInEmail)}. Sign in with the invited address to accept it.</p>`;
  const form = input.matches
    ? `<form method="post" action="/accept-invitation">
  <input type="hidden" name="invitationId" value="${escapeHtml(input.invitationId)}">
  <button type="submit">Join ${escapeHtml(input.companyName)}</button>
</form>`
    : "";
  return layout(
    "Accept invitation",
    `<h1>Join ${escapeHtml(input.companyName)}</h1>
<p class="muted">Invitation for <strong>${escapeHtml(input.invitedEmail)}</strong>.</p>
${input.error ? `<p class="error">${escapeHtml(input.error)}</p>` : ""}
${mismatch}
${form}`,
  );
}

export function html(
  body: string,
  status = 200,
  options: { formActionOrigins?: string[] } = {},
): Response {
  // CSP `form-action` also restricts where a form's response may redirect, so
  // the consent page must allow the OAuth client's registered return origin
  // (Claude, ChatGPT, a local app, ...), which Better Auth has verified
  // against the client's registered redirect URIs.
  const extra = (options.formActionOrigins ?? [])
    .map((origin) => ` ${origin}`)
    .join("");
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Auth pages must not be cached, and they run no scripts.
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${extra}; base-uri 'none'; frame-ancestors 'none'`,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}
