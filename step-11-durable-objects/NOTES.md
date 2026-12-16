# Step 11 notes

/mcp: https://learn-mcp-step-11.umairhhanif0.workers.dev/mcp

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 D, 7 A, 8 B, 9 C, 10 C, 11 D, 12 B, 13 A, 14 C, 15 D

## What I built

- `UserState` Durable Object (SQLite storage) in `src/user-state.ts`, exported from the Worker and bound as `USER_STATE` in `cloudflare.config.ts`.
- One object per user, named `org:<orgId>:user:<userId>` with `tenantObjectName()`, so a user in one company can never share state with another company.
- Draft tools: `add_to_draft` (merges repeated products, max 10,000 items), `view_draft`, `clear_draft`, `submit_draft` (saves the order, then clears the draft; the draft stays if validation fails).
- Rate limit: 20 write calls per minute per user, shared across all write tools, using a fixed window in the user's Durable Object; refused calls get a clear error with seconds to wait.
- 24-hour draft expiry with a Durable Object alarm: each draft write schedules an alarm; the alarm handler deletes an expired draft or re-arms for a fresh one, and `deleteDraft` removes the alarm.

## Verification

- `npm run typecheck` passes.
- `test/user-state.spec.ts`: 7/7 tests pass - cross-company routing, draft merge, parallel adds, rate limit (25 simultaneous calls, 20 allowed / 5 refused), expired draft cleared by alarm, fresh draft re-armed.
- `test/tenancy/isolation.spec.ts`: 11/11 pass after fixing the outdated `skill://` assertion.
- Live on Cloudflare: draft created over several messages, submitted for `$49.00`, draft cleared; rate limit refused calls after 20 with the expected message.
- Deployed with D1 auth migrations applied; Durable Object namespace `learn-mcp-step-11_UserState` (SQLite) is registered.

## Challenges

- **Neon branch limit (10 per project):** the old project already had 10 branches, so `step-11` could not be created. Fixed by starting a new Neon project (`learn-mcp-step-11`, id `muddy-mud-53920138`) with `step-11` and `step-11-enterprise` branches.
- **Hyperdrive limit (10 per account):** the enterprise config could not be created. Deleted the old `learn-mcp-step-06` config (approved) and created `learn-mcp-step-11-enterprise`.
- **Hyperdrive create failed at first:** the interactive prompt never asked for the origin (DNS lookup error), and the first attempt used the placeholder host in `.dev.vars`. Fixed by passing the origin flags from `.dev.vars` (pooled host, user `sales_connector`) after the real Neon values were in place.
- **Hyperdrive query caching was on by default:** turned it off with `cf hyperdrive edit --caching-disabled true`, as the bootcamp requires.
- **One failing test (`test/tenancy/isolation.spec.ts`):** an assertion still assumed only widget resources exist, but step 10 added `skill://` resources. Investigated it (not a tenant leak - the content check passed), updated the assertion, then 11/11 passed.
- **First deploy failed with `BETTER_AUTH_SECRET is not set`:** the secret could not be set before the Worker existed. Deployed with a temporary `--secrets-file` holding only that secret, then deleted the file.
- **Durable Object stub type was not inferred:** the self-referencing binding returns an untyped stub, so `userState()` casts it to `DurableObjectStub<UserState>` with a comment explaining why.

## Screenshots

- `screenshots/claude0.png` ... `screenshots/claude4.png`: Claude - draft order over several messages, submit, rate-limit error.
- `screenshots/chatgpt0.png` ... `screenshots/chatgpt6.png`: ChatGPT - draft order over several messages, submit, rate-limit error.

## Reflection

- I learned that a Durable Object is one named object per user with its own storage, so the draft and the rate-limit count stay exact even when two calls arrive at the same moment, and that an alarm can clear a stale draft with no traffic at all.
- What was hard was the setup around it: the Neon and Hyperdrive limits, a failing test that turned out to be an outdated assertion rather than a tenant leak, and a deploy that needed a secret before the Worker existed. I got past each one by reading the error, checking the docs, and fixing the real cause instead of guessing.
- Next I want to learn on my own about making submit fully idempotent, so a retry can never save an order twice, and about Durable Object SQL storage.
