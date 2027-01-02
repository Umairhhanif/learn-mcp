# Production plan: `learn-mcp-step-18`

**Status:** Approved by the learner, with the zero-cost eval gate revision (two-part fail-closed gate: always-on `--validate` plus protected `production` environment manual approval after the learner's manual staging pass; optional paid automated evals only if `ANTHROPIC_API_KEY` is added later).

## Goal

Take Stockroom's sales MCP server from a local-only step to a safe, repeatable release setup on **Cloudflare account `third-account`**, with separate **dev**, **staging** and **production** environments, matching tests and migrations, a CI/CD pipeline, and a tested rollback path.

This follows the learner's design decision:

- **Isolated per environment:** Neon data, D1 auth database, KV settings, secrets/keys, public URL, and every Queue, Durable Object namespace and Workflow.
- **Same in every environment:** the same source code, dependencies, migrations, binding names, RLS/security rules, observability, CI checks and tests.

## Environment layout

`cloudflare.config.ts` becomes a function of `mode` and returns one complete config per mode. No mode shares another mode's bindings or data.

Mode mapping:

- `production` → production resources (also the default for a bare `cf build` in Vite)
- `staging` → staging resources
- `development`, `test`, `dev`, and `undefined` → local/dev resources so `cf dev`, Vitest and `cf workers types` keep working with no accidental production deploy
- any unknown mode → fail fast with a clear error listing the valid modes

### URLs and custom domain

The learner has **no custom domain** and has chosen the zero-cost route, so public URLs use the existing `umairhhanif03.workers.dev` subdomain:

| Environment | Worker name | Public URL | `BETTER_AUTH_URL` |
| --- | --- | --- | --- |
| dev (local only) | `learn-mcp-step-18-dev` (not deployed) | local `http://localhost:8787/mcp` | `http://localhost:8787` (`.dev.vars`) |
| staging | `learn-mcp-step-18-staging` | `https://learn-mcp-step-18-staging.umairhhanif03.workers.dev/mcp` | `https://learn-mcp-step-18-staging.umairhhanif03.workers.dev` |
| production | `learn-mcp-step-18` | `https://learn-mcp-step-18.umairhhanif03.workers.dev/mcp` | `https://learn-mcp-step-18.umairhhanif03.workers.dev` |

`domains` note: the prompt's custom-domain mechanism is `domains: [...]` on the Worker config, which makes `cf deploy` attach the hostname. With no zone in `third-account`, there is no hostname to declare now. The plan keeps the per-environment `BETTER_AUTH_URL` structure ready; if the learner later adds a domain, we add one unique hostname per environment (for example `staging.<domain>` and `app.<domain>`) under `domains`, update `BETTER_AUTH_URL`, and redeploy. This is the only deviation from the step 18 prompt text and comes from the zero-cost decision.

### Resource matrix

Production uses the step-18 resources already created while copying step 17; staging and dev get their own resources so nothing crosses environments.

| Resource | dev (local) | staging | production |
| --- | --- | --- | --- |
| Worker mode | `dev` / `test` (local only) | `staging` | `production` |
| Worker name | `learn-mcp-step-18-dev` (not deployed) | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Neon shared branch | `dev` in new project `learn-mcp-step-18-envs` | `staging` in new project `learn-mcp-step-18-envs` | existing `step-18` in `learn-mcp-step-15` project |
| Neon enterprise branch | `dev-enterprise` in new project | `staging-enterprise` in new project | existing `step-18-enterprise` |
| D1 (`AUTH_DB`) | new `learn-mcp-step-18-dev-auth` | new `learn-mcp-step-18-staging-auth` | existing `learn-mcp-step-18-auth` (`6c589bd4-8d05-4ee0-b7f9-20249cc051af`) |
| KV (`COMPANY_SETTINGS`) | new `learn-mcp-step-18-dev-settings` | new `learn-mcp-step-18-staging-settings` | existing `learn-mcp-step-18-settings` (`3fc3b669cecd42ca9338c13d40995494`) |
| Hyperdrive (`HYPERDRIVE`) | new `learn-mcp-step-18-dev` (caching disabled) | new `learn-mcp-step-18-staging` (caching disabled) | existing `learn-mcp-step-18` (`cc0ed0ed...`, caching disabled) |
| Hyperdrive (`HYPERDRIVE_ENTERPRISE`) | new `learn-mcp-step-18-dev-enterprise` (caching disabled) | new `learn-mcp-step-18-staging-enterprise` (caching disabled) | existing `learn-mcp-step-18-enterprise` (`203ff8e4...`, caching disabled) |
| Import queues | names declared for dev config only; local Queues simulation | `learn-mcp-step-18-staging-order-imports` + `-dlq` | `learn-mcp-step-18-order-imports` + `-dlq` |
| Event queues | names declared for dev config only; local Queues simulation | `learn-mcp-step-18-staging-events` + `-dlq` | `learn-mcp-step-18-events` + `-dlq` |
| Workflow | `learn-mcp-step-18-dev-sales-report` (local simulation) | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| Durable Object exports | `UserState`, `CompanyEvents` (SQLite) | `UserState`, `CompanyEvents` (SQLite) | `UserState`, `CompanyEvents` (SQLite) |
| Rate limit namespace | dev namespace | staging namespace | production namespace `10018` |

**Neon project decision:** the current project `royal-unit-86582078` already has 9 of the free plan's 10 branches (`main`, `step-15` through `step-18`, including enterprise branches). To avoid deleting earlier graded work, create one new Neon project, `learn-mcp-step-18-envs`, for the four dev/staging branches. Production keeps the existing `step-18` and `step-18-enterprise` branches. Free-plan project and branch limits are respected; no branch is deleted as part of this step.

**Provisioning notes:** every new Hyperdrive config is created by the learner in their terminal with `npx cf hyperdrive create` using the environment's branch owner/connector details, with `caching.disabled = true`, because a Hyperdrive command carries a database password. New D1/KV namespaces and the Neon project are created with the learner's approval. D1 migrations are applied per environment (using `--local` for local work and the environment's database ID for remote), and Neon migrations run separately for each branch's shared and enterprise databases. `sales_connector`'s password is set once per branch with `npm run db:connector-password`; no password is stored in config or git.

## Secrets and configuration

- **Per-environment Worker secrets:** `BETTER_AUTH_SECRET` and `HMAC_SECRET` are generated separately for dev, staging and production (at least 32 random bytes each; no reuse across environments). Dev keeps its values only in git-ignored `.dev.vars`. Staging and production values are stored as GitHub environment secrets (`STAGING_BETTER_AUTH_SECRET`, `STAGING_HMAC_SECRET`, `PRODUCTION_BETTER_AUTH_SECRET`, `PRODUCTION_HMAC_SECRET`) and uploaded to the matching Worker with `cf deploy --secrets-file` on each CI deploy; they can also be rotated with `cf workers secrets update <NAME> --mode <mode> --worker <worker-name>` in the learner's terminal. They never appear in `cloudflare.config.ts`, CI logs or commits. Rotating one environment only signs out that environment.
- **Per-environment non-secret text:** `BETTER_AUTH_URL` is a `bindings.text(...)` value in `cloudflare.config.ts`, matched to the table above. If `SSO_TRUSTED_ORIGINS` is used, it is set separately per environment and never shares staging and production identity providers.
- **Local/scripts only:** `.dev.vars` keeps dev `DATABASE_URL`/`DATABASE_URL_UNPOOLED`, `ENTERPRISE_*`, `CONNECTOR_PASSWORD`, `TEST_DATABASE_URL`, Workers AI and Anthropic tokens. `.dev.vars.example` documents every name with placeholders; `.dev.vars` stays git-ignored.
- **GitHub Actions secrets (new):**
  - `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for `third-account`, with a least-privilege token covering the deploy and migration operations needed (Workers Scripts, D1, KV, Queues; no Global API Key).
  - Staging and production owner connection strings for migrations: `STAGING_DATABASE_URL_UNPOOLED`, `STAGING_ENTERPRISE_DATABASE_URL_UNPOOLED`, `PRODUCTION_DATABASE_URL_UNPOOLED`, `PRODUCTION_ENTERPRISE_DATABASE_URL_UNPOOLED`.
  - Staging and production Worker auth secrets: `STAGING_BETTER_AUTH_SECRET`, `STAGING_HMAC_SECRET`, `PRODUCTION_BETTER_AUTH_SECRET`, `PRODUCTION_HMAC_SECRET`, uploaded with `--secrets-file` on deploy.
  - `ANTHROPIC_API_KEY` is **optional** for the eval job. With a key (ideally kept only for evals, with a small spend limit, not a live product key), CI runs the paid automated evals against staging. On the zero-cost route (no key), CI never runs paid evals; it always runs the offline `--validate` check, and production waits on the protected `production` environment's manual approval after the learner's manual 30-prompt pass on staging.
  - `STAGING_MCP_ACCESS_TOKEN` (staging test user) is read only when the optional `ANTHROPIC_API_KEY` is configured; refreshed by the learner when it expires. An expired token makes the automated eval gate fail closed and block production rather than skip the check.
  - `STAGING_MCP_URL` is not secret (`https://learn-mcp-step-18-staging.umairhhanif03.workers.dev/mcp`); it can be a workflow env value.
  - Existing step 17 test secrets (`STEP17_TEST_DATABASE_URL`, `STEP17_HMAC_SECRET`, `STEP17_BETTER_AUTH_SECRET`) stay for the automated test job; with a Neon scratch-database URL that never points at shared data.
- **GitHub environments:** create `staging` and `production` environments in the fork. `production` has required reviewer approval before its deploy job runs. Staging and production secrets stay scoped to their environment where GitHub supports it.
- **No secret is committed:** `.dev.vars`, tokens, connection strings and plaintext keys never enter git, `cloudflare.config.ts`, workflow files or logs. `.dev.vars.example` only has placeholders.

## Application configuration changes (prompt 3)

- Add the mode switch to `cloudflare.config.ts`; keep binding names identical in all modes (`AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `COMPANY_SETTINGS`, `AI`, `USER_STATE`, `COMPANY_EVENTS`, `PAGE_RATE_LIMIT`, `EVENTS`, `ORDER_IMPORTS`, `REPORT_WORKFLOW`, `BETTER_AUTH_URL`).
- Each mode gets its own queue, Workflow, Durable Object export and rate-limit namespace values so staging jobs cannot consume or overwrite production jobs.
- Add explicit npm scripts:
  - `build:staging`, `deploy:staging` using `--mode staging`
  - `build:production`, `deploy:production` using `--mode production`
  - keep `dev` on local `cf dev`; remove or replace the ambiguous bare `deploy` script so a production deploy is never one accidental command.
  - add helpers to apply D1 migrations to the selected environment ID, and run `db:migrate:all` with environment-specific URLs.
- Keep `typecheck`, `test`, `build:widgets`, architecture check and evals working; test mode must not read staging/production resources.

## CI/CD (prompt 4)

Extend `.github/workflows/step-18-ci.yml`:

1. **Checks job (all pushes and pull requests):** `npm ci`, `npm run typecheck`, `bash scripts/check-architecture.sh`, `npm test` (Workers runtime including the cross-tenant suite). Existing `STEP17_*` test secrets feed scratch databases only.
2. **Staging deploy (push to `main`, after checks pass):**
   - Build once with `npm run build:widgets` then `npx cf build --mode staging`; keep `.cloudflare/output/v1/` as the build artifact.
   - Apply staging D1 migrations and staging Neon migrations (shared + enterprise) before deploy.
   - Deploy the prebuilt artifact with `npx cf deploy --prebuilt --mode staging --message "staging <sha>" --tag "staging-<sha>"`.
   - Record a read-only staging `/mcp` smoke check after deploy (a tokenless request must return the 401 + RFC 9728 `WWW-Authenticate` response, proving `/mcp` is served). The authenticated read-only call is part of the staging verification/release gate.
   - **Eval gate job (after staging deploy, same commit):**
     - Always run `npm run evals -- --validate` (offline, no env vars, no network) and fail the gate if it does not pass.
     - Optional paid automated path: if the optional repository secret `ANTHROPIC_API_KEY` and `STAGING_MCP_ACCESS_TOKEN` are configured, run `npm run evals` against `STAGING_MCP_URL`, save `evals/results.json` and `evals/results.md` as CI artifacts, and fail if it exits non-zero or the pass rate drops below the approved baseline. If `ANTHROPIC_API_KEY` is set but the token is missing or expired, the gate fails closed and blocks production rather than skipping.
     - Zero-cost path (no `ANTHROPIC_API_KEY`): the paid automated run is skipped by design, not silently; the job records a notice that the manual staging evaluation is required. Production remains blocked by the protected `production` environment's manual approval. Before approving, the learner runs all 30 prompts against staging in claude.ai and ChatGPT, records results and pass rate in `NOTES.md` and the release evidence (step 17 baseline: 29/30 pass + P21 N/A per client), and does not approve if the pass rate drops.
3. **Production gate and deploy (manual approval):**
   - The production job targets the protected GitHub `production` environment (required reviewer configured in the fork) and waits for the learner's approval before running any production step.
   - Before approval is offered, the checks, staging deploy and eval-gate jobs must have passed on the same commit.
   - Eval gate: compare the staging pass rate to the last approved production baseline (step 17 manual evidence: 29/30 pass + P21 N/A per client) when the optional automated run is configured; the release is blocked if `npm run evals` exits non-zero or the pass rate drops below the baseline, and an expired token blocks rather than skips. Without `ANTHROPIC_API_KEY`, the learner's manual staging pass and approval are the gate.
   - After approval, build once with `npx cf build --mode production` (same commit, same lockfile), apply production D1 and Neon migrations, deploy with `npx cf deploy --prebuilt --mode production --message "production <sha>" --tag "production-<sha>"`.
   - Cloudflare's Build Output records the mode, so each environment has its own single build from the same tested commit; `--prebuilt` is never mixed with a different mode's output.
   - Smoke check production with one read-only `/mcp` call as a test user.
4. **Release metadata:** pass `--message` (commit and release version) and `--tag` to Worker versions; keep workflow logs and eval artifacts for evidence.
5. **Manual deploy path:** document the equivalent learner-run commands for staging/production in `README`/release checklist; CI is the normal path, not a second untested path.

## Staging data and verification gate

- Seed staging with the test companies and reproducible seed data from step 17 so the eval connector cases, oracle cases and cross-client tests have known answers. Production starts with its own test accounts/company for smoke checks; staging never points at production data, keys or queues.
- Before each production release, from `docs/agentic-app-verification.md`:
  - rerun the automated tests and cross-tenant suite (CI);
  - run the eval gate against staging;
  - rerun `npm run verify:oracle` against staging and compare with `verification/oracle.md`;
  - rerun the browser check on staging (the learner's chosen browser driver from step 17) and save screenshots;
  - update `VERIFICATION.md` to the commit/version being released, with staging URL, CI run link, eval results, oracle comparison and browser evidence.
- If a required check is failed, skipped, or its token expired, production stays blocked.

## Releases, rollback and review (prompt 6)

- Create `RELEASE.md` with: versioning (git tag + Worker version tag/message tied to a commit), changelog entry, pre-release checks, staging verification gate, production approval, gradual rollout (10% → 50% → 100% using Worker versions/deployments for later releases), post-release smoke read call, logs/traces watch (`cf observability tail` / dashboard) and rollback steps.
- Rollback procedure: use Cloudflare Workers Deployments rollback to the previous known-good version (dashboard or CLI); keep at least the last two production versions; bindings/resources are not rolled back by a Worker rollback. Neon migrations are forward-only and never edited once applied; for any breaking schema change the expand/contract rule must keep the previous Worker version working during the rollback window.
- Practice rollback: perform one real rollback and restore to the new version, recording version IDs and verification evidence.
- Draft `REVIEW.md` with the learner-approved rules from prompt 6: scope matches approved plan, tenant isolation/permissions/secrets, `ARCHITECTURE.md` rules, tool schemas/descriptions/annotations, and `VERIFICATION.md` matching the released commit; every finding labelled blocking/important/minor. No production deploy while a blocking finding or required check is unresolved; departures from this plan require an updated approved plan.

## Cross-client testing (prompt 5)

Write a manual markdown checklist covering every tool and widget in **claude.ai / Claude Desktop** (primary) and **ChatGPT** (custom MCP server): OAuth sign-in, tool listing, each tool call, resources/prompts where still present, widgets, elicitation confirmations and read-only/cross-tenant refusals. Use staging/production test accounts only; save `claude.png` and `chatgpt.png` (cropped of private data) in the step folder and update `NOTES.md`.

## Files this plan will add or change (once approved)

- `cloudflare.config.ts` — mode switch and per-environment bindings/URLs.
- `package.json` — explicit env scripts and D1 migration helpers; `.dev.vars.example` documentation updates (no real values).
- `.github/workflows/step-18-ci.yml` — checks, staging deploy + eval gate, production approval/deploy.
- `plan.md` (this file), later `CROSS-CLIENT-TEST-PLAN.md`, `RELEASE.md`, `REVIEW.md`, refreshed `VERIFICATION.md`, and `NOTES.md` entries.
- New Cloudflare resources (staging/dev D1, KV, Hyperdrive, queues/workflow) and one new Neon project with four dev/staging branches; no deletion of existing graded resources.

## Cost and cleanup check

- No paid features, custom domain, or plan upgrades. Uses Workers Free, Neon Free (new project's branches stay under the 10-branch per-project cap), D1 free limit (currently 2, adding 2), Hyperdrive free limit (currently 4, adding 4; 10 per account), and existing account limits for Queues/Workflows/DO.
- `.dev.vars` stays local; no secret or connection string is committed. Old graded Workers/branches are not touched by this plan.

## Approval requested

Please approve this plan (or tell me what to change) before I change `cloudflare.config.ts`, create the new Neon project/branches or Cloudflare resources, or edit the CI workflow.

Confirmed with the learner already:

- No custom domain; use the zero-cost `workers.dev` URLs above.
- Isolation/parity split described at the top.
