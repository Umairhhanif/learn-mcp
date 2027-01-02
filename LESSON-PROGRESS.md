# Lesson Progress

- Step: 18 — Deploying and Testing on claude.ai, Claude Desktop and ChatGPT (prompt 4, CI/CD)
- Last finished: prompt 4 workflow written, locally validated, GitHub secrets configured, staging/production Queues created, and staging deployed successfully. Smoke check found a workers.dev propagation delay (404 before 401); script now retries up to 60s and passes locally.
  - First CI run: `checks` passed, staging D1/Neon migrations and deploy succeeded; smoke failed on immediate 404, so eval gate and production were skipped. After smoke fix, rerun CI.
  - `.github/workflows/step-18-ci.yml` now has `checks`, `deploy-staging` (main only), `eval-gate`, and `deploy-production` behind protected `production` environment approval.
  - Staging/production Worker secrets (`BETTER_AUTH_SECRET`, `HMAC_SECRET`) upload from GitHub environment secrets via `cf deploy --secrets-file`; app secrets are never committed.
  - Zero-cost eval gate: `npm run evals -- --validate` always runs; paid automated evals run only if optional `ANTHROPIC_API_KEY` + `STAGING_MCP_ACCESS_TOKEN` are set, failing closed if the key is set and token is missing. Without a key, production requires the learner's manual 30-prompt staging pass before approval.
  - Added `scripts/smoke-mcp.sh` (tokenless `/mcp` must return 401 + `WWW-Authenticate: Bearer`) and `db:migrate:all:production` script.
  - Checks passed: workflow YAML parses with 4 jobs; `npm run evals -- --validate` passes; smoke script syntax passes; `build:staging` + `cf deploy --prebuilt --mode staging --dry-run --secrets-file ...` accepted both secrets and showed correct staging resources; build output removed afterward.
- Next: commit/push smoke retry fix, observe CI run through staging smoke, eval gate, then production approval (manual 30-prompt staging pass before approving).
- Reminder: learner commits/tags/pushes in GitHub Desktop; agent never commits or pushes.
