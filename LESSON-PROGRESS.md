# Lesson Progress

- Step: 18 — Deploying and Testing on claude.ai, Claude Desktop and ChatGPT (prompt 4, CI/CD)
- Last finished: prompt 4 workflow written, locally validated, and GitHub secrets configured (staging/production environment secrets + repository secrets, including rotated Cloudflare API token and account ID).
  - `.github/workflows/step-18-ci.yml` now has `checks`, `deploy-staging` (main only), `eval-gate`, and `deploy-production` behind protected `production` environment approval.
  - Staging/production Worker secrets (`BETTER_AUTH_SECRET`, `HMAC_SECRET`) upload from GitHub environment secrets via `cf deploy --secrets-file`; app secrets are never committed.
  - Zero-cost eval gate: `npm run evals -- --validate` always runs; paid automated evals run only if optional `ANTHROPIC_API_KEY` + `STAGING_MCP_ACCESS_TOKEN` are set, failing closed if the key is set and token is missing. Without a key, production requires the learner's manual 30-prompt staging pass before approval.
  - Added `scripts/smoke-mcp.sh` (tokenless `/mcp` must return 401 + `WWW-Authenticate: Bearer`) and `db:migrate:all:production` script.
  - Checks passed: workflow YAML parses with 4 jobs; `npm run evals -- --validate` passes; smoke script syntax passes; `build:staging` + `cf deploy --prebuilt --mode staging --dry-run --secrets-file ...` accepted both secrets and showed correct staging resources; build output removed afterward.
- Next: delete local `.env.ci-secrets`, commit/push prompt 4 in GitHub Desktop (exclude `.claude/settings.local.json` and secret files), then observe first CI run: `checks` -> `deploy-staging` -> `eval-gate` -> `deploy-production` pending approval.
- Reminder: learner commits/tags/pushes in GitHub Desktop; agent never commits or pushes.
