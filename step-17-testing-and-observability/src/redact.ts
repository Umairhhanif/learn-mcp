// Scrubbing of secrets from anything we log, return or store (prompt 6).
//
// Two layers: literal values of the Worker's secret env vars, and shapes that
// are always secret no matter where they came from (connection-string
// credentials, bearer/basic tokens, JWTs, Standard Webhooks signing secrets,
// credential key=value pairs). Tool arguments and results are never written to
// the audit table; this is the second guard for error text and logs.

// Every env var that holds a credential, by its binding name. Values shorter
// than 8 characters are skipped: too likely to match ordinary text.
const SECRET_ENV_KEYS = [
  "BETTER_AUTH_SECRET",
  "HMAC_SECRET",
  "CONNECTOR_PASSWORD",
  "DATABASE_URL",
  "DATABASE_URL_UNPOOLED",
  "ENTERPRISE_DATABASE_URL",
  "ENTERPRISE_DATABASE_URL_UNPOOLED",
  "TEST_DATABASE_URL",
  "WORKERS_AI_API_TOKEN",
  "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
  "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE",
] as const;

const MIN_ENV_SECRET_LENGTH = 8;

// [pattern, replacement]. Order matters: the specific formats run before the
// generic key=value rule so the readable labels stay in the log line.
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // Connection strings: the userinfo carries the password, and the host and
  // database name are not ours to scatter through logs either.
  [/\b(postgres(?:ql)?):\/\/[^\s"'`<>)\]}]+/gi, "$1://[redacted]"],
  // Authorization headers and bearer/basic tokens.
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]"],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, "Basic [redacted]"],
  // Standard Webhooks signing secrets (whsec_ + base64).
  [/\bwhsec_[A-Za-z0-9+/=_-]{8,}/gi, "whsec_[redacted]"],
  // Compact-serialized JWTs, e.g. Better Auth access tokens.
  [
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
    "[redacted-jwt]",
  ],
  // key=value or "key": "value" assignments whose key names a credential.
  // Skip values already replaced above ("Bearer [redacted]" stays readable)
  // and the auth scheme words themselves.
  [
    /\b(client[_-]?secret|hmac[_-]?secret|private[_-]?key|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|authorization|password|passwd|pwd|secret|token)(["']?\s*[:=]\s*["']?)(?!(?:Bearer|Basic)\b)([^\s"'&,;}\]]+)/gi,
    "$1$2[redacted]",
  ],
];

/**
 * Replace every known secret value and every secret-shaped span in `text`.
 * Returns a new string; input untouched. Never throws.
 */
export function redactSecrets(text: string): string {
  let out = text;
  for (const key of SECRET_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string" && value.length >= MIN_ENV_SECRET_LENGTH) {
      out = out.split(value).join("[redacted]");
    }
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** The message of an unknown thrown value, scrubbed of secrets. */
export function redactError(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}
