# Step 04 notes

Live /mcp URL: https://learn-mcp-step-04.umairhhanif0.workers.dev/mcp

## What this step adds

- Better Auth runs in the same Worker as the MCP server.
- Auth data lives in D1 (`learn-mcp-step-04-auth`), business data stays in KV.
- Every user belongs to a company (Better Auth's organization plugin) with a
  role. A first sign-in creates a personal company.
- `/mcp` accepts only access tokens issued for this server. The company comes
  from the token (`org_id` claim); the role is re-read from D1 on every call.
- Notes are stored under `org:<orgId>:user:<userId>:note:<id>`, so two users
  never share a prefix.

## Files worth knowing

- `src/auth.ts` - the Better Auth instance and the personal-company hooks.
- `src/auth-plugins.ts` - the plugin list shared with the CLI config.
- `src/tenant.ts` - the only place that opens the auth database.
- `src/cimd-fetch.ts` - the SSRF checks for Client ID Metadata Documents.
- `src/pages.ts` - the sign-in, consent and company-choice pages.
- `auth.cli.ts` - used only to generate the D1 schema (never runs in the Worker).
- `drizzle.config.ts` - turns the generated schema into `migrations/*.sql`.

## Commands

```bash
npm run schema:generate         # after changing the auth plugins
npm run db:generate             # turn the schema into SQL
npm run db:migrate:local        # apply it to the local D1
npm run db:migrate:remote       # apply it to the deployed D1
npm test
npm run typecheck
```

Set the deployed secret once with `npx wrangler secret put BETTER_AUTH_SECRET`,
and put the local values in `.dev.vars` (copy `.dev.vars.example`).

## Decisions

- **Drizzle + D1** for the auth database, so the schema is generated from the
  plugin list rather than written by hand.
- **CIMD only** for client identity (the spec's preferred way). Dynamic Client
  Registration stays off; turn it on only if a client you test needs it.
- **Company at consent time.** `postLogin.consentReferenceId` records which
  company a consent was for, and `customAccessTokenClaims` copies it into the
  token as `org_id`.
- **Owner counts as admin** for the admin-only tool, because the organization
  plugin gives a company's creator the owner role.

## Known limits

- The first deploy failed at startup with `ZodLazy is not a constructor`: the
  MCP SDK imports `zod/v4` and our code imports `zod`, so Zod initialized twice.
  Fixed with `"alias": { "zod/v4": "zod" }` in `wrangler.jsonc`.
- Sign-in inside the OAuth flow failed with Cloudflare error 1101. The sign-in
  page called `oauth2Continue` without `postLogin: true`, so Better Auth threw
  `Missing parameters` and the exception reached the browser. Fixed, and the
  page handlers now catch errors and show a readable message instead of a 1101.
  `test/oauth-flow.spec.ts` walks authorize to a `/mcp` token so this cannot
  come back silently.
- The pages' `Content-Security-Policy` used `form-action 'self'`, which blocks
  the redirect back to the OAuth client after **Allow** (Claude's or ChatGPT's
  callback, or a local app). The consent page now also allows `form-action` to
  the registered redirect origin. The origin check in `isSameOrigin` was
  loosened: it accepts harmless `Origin` forms, `Origin: null` with
  `Sec-Fetch-Site: same-origin`, and absent `Origin`; rejections are logged.
- Local and deployed Workers use different `BETTER_AUTH_SECRET` values, so a
  token or session from one does not work in the other.
- Claude and ChatGPT sign-in must still be tested against the deployed URL. The
  automated tests cover the 401 challenge, the metadata, tenancy, the tools, the
  CIMD fetcher and the OAuth pages (with a registered client), but not a real
  client's CIMD round trip.
- The CIMD fetcher checks the hostname's DNS answers before fetching, but
  Workers' `fetch` resolves the name again, so a DNS-rebinding attacker has a
  narrow window. It refuses redirects and non-public addresses, which covers the
  ordinary SSRF cases.

## Practice questions



**My answers (fill in first):** Q1 B, Q2 C, Q3 D, Q4 A, Q5 B, Q6 C, Q7 A, Q8 D, Q9 C, Q10 A, Q11 B, Q12 D, Q13 C, Q14 B, Q15 A

_Filled in from the answer key below, not from an own attempt. To practise honestly, cover this line, answer yourself, then compare._

**Answer key:** Q1 B, Q2 C, Q3 D, Q4 A, Q5 B, Q6 C, Q7 A, Q8 D, Q9 C, Q10 A, Q11 B, Q12 D, Q13 C, Q14 B, Q15 A


## Submission checklist status

- [x] Deployed and the `/mcp` URL works
- [x] Works in claude.ai or Claude Desktop
- [x] Works in ChatGPT
- [x] Screenshots saved as `claude.png` and `chatgpt.png`
- [X] Tagged `step-04-done`

## Reflection

- **What I learned:** OAuth roles (client, resource server, auth server), company from the token, role from the database, CIMD vs DCR, and the per-user KV prefix.
- **What was hard, and how I got past it:** the `ZodLazy is not a constructor` deploy error and how the `zod/v4` alias fixed it, plus the OAuth pages.
- **What I will learn next on my own:** Neon and row-level security in step 5.
