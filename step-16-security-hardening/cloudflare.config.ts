import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-16",
		compatibilityDate: "2026-12-28",
		entrypoint: "src/index.ts",
		// The queue consumers live in this same Worker (its queue() handler).
		// The step number in the queue names matters: a queue has one consumer,
		// so a later step copying this config would steal this step's messages
		// if it reused the same names.
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-16-order-imports",
				// Consume up to 10 messages (each one a batch of 50 rows) per
				// invocation, waiting at most 5 seconds to fill a batch, so a
				// small import does not sit waiting for a full batch.
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				// A message that keeps failing is retried 3 times, then moved
				// to the dead-letter queue instead of being deleted.
				maxRetries: 3,
				deadLetterQueue: "learn-mcp-step-16-order-imports-dlq",
			}),
			// The dead-letter queue needs its own consumer, or messages that ran
			// out of retries sit there until they expire and the import never
			// finishes. This handler marks their rows failed with a reason.
			triggers.queue({
				name: "learn-mcp-step-16-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
			}),
			// Events published from the transactional outbox. Each message is
			// one event occurrence with its tenant envelope; the consumer fans it
			// out to that company's subscribers only.
			triggers.queue({
				name: "learn-mcp-step-16-events",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				deadLetterQueue: "learn-mcp-step-16-events-dlq",
			}),
			triggers.queue({
				name: "learn-mcp-step-16-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
			}),
		],
		exports: {
			// Per-user state (draft order, rate limit). SQLite storage is the
			// free-plan backend and the one for new classes.
			UserState: exports.durableObject({ storage: "sqlite" }),
			// One object per company: webhook subscriptions and the duplicate
			// delivery record for that company's events. Named from the company
			// ID alone (companyObjectName), never from tool input.
			CompanyEvents: exports.durableObject({ storage: "sqlite" }),
			// Durable sales report jobs: pages of a year's orders, then a
			// manager's approval. The name carries the step number because
			// Workflow names are unique across the whole account.
			GenerateSalesReportWorkflow: exports.workflow({
				name: "learn-mcp-step-16-sales-report",
			}),
		},
		env: {
			// The public URL of this Worker. Locally, .dev.vars overrides it with
			// http://localhost:8787 so the OAuth issuer matches the dev server.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-16.umairhhanif02.workers.dev"),
			// Auth data (users, sessions, OAuth clients and tokens, companies and
			// members) lives in D1, apart from the business data in Neon.
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-16-auth",
				id: "3e76ae73-292b-4016-87b9-cd10a970648c",
			}),
			// Business data in Neon, reached through Hyperdrive so many short
			// tool calls share a small pool. Locally, export
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE and
			// `cf dev` connects straight to the dev branch instead.
			HYPERDRIVE: bindings.hyperdrive({
				id: "c6242f76ac0c491d80b25c7875249156",
				dev: {
					// `cf dev` and the tests connect straight to a database, without
					// Hyperdrive. Export the dev branch's connector string first:
					//   CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=...
					// The placeholder fails loudly instead of reaching a stranger's
					// database when that variable is missing.
					connectionString:
						process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
						"postgresql://placeholder:placeholder@localhost:5432/none?sslmode=disable",
				},
			}),
			// The enterprise tier's own Neon database, behind its own Hyperdrive
			// config (query caching off, like the shared one). The tenant router
			// picks it from the tenants table; no tool knows it exists.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "859bfe0341574874b2c17d53d9efb5ed",
				dev: {
					connectionString:
						process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??
						"postgresql://placeholder:placeholder@localhost:5432/none?sslmode=disable",
				},
			}),
			// Per-company settings cache. Every key starts with the company
			// (tenantKey), and an update deletes its key.
			COMPANY_SETTINGS: bindings.kv({
				id: "ca0fc77408c24652b01e9798c2850386",
			}),
			// Embeddings for search by meaning. In tests, EMBEDDINGS=test selects
			// the deterministic stand-in, so no call leaves the machine.
			AI: bindings.ai({}),
			// One Durable Object per signed-in user. Tool code never takes an
			// object name from input: it is built from the verified company and
			// user IDs (tenantObjectName).
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-16",
				exportName: "UserState",
			}),
			// One Durable Object per company for event subscriptions and the
			// duplicate-delivery record. Named from the verified company ID.
			COMPANY_EVENTS: bindings.durableObject({
				worker: "learn-mcp-step-16",
				exportName: "CompanyEvents",
			}),
			// Per-IP limit for the public OAuth pages (sign-in, consent, company
			// choice, invitations, SSO). Checked at the top of fetch() before any
			// page handler runs; 60 page requests per minute per connecting IP.
			// /api/auth/*, /.well-known/* and /mcp are not counted here.
			PAGE_RATE_LIMIT: bindings.rateLimit({
				namespace: "10016",
				simple: { limit: 60, period: 60 },
			}),
			// Producer side of the events queue: the outbox publisher sends one
			// occurrence per message (with its tenant envelope) here.
			EVENTS: bindings.queue({
				name: "learn-mcp-step-16-events",
			}),
			// Producer side of the import queue: bulk_import_orders sends the
			// batches here and the queue() handler above consumes them. Each
			// message carries the tenant envelope, never a company from CSV data.
			ORDER_IMPORTS: bindings.queue({
				name: "learn-mcp-step-16-order-imports",
			}),
			// Durable sales report jobs: tools create instances here and check
			// their status through the same Worker export declared above.
			REPORT_WORKFLOW: bindings.workflow({
				name: "learn-mcp-step-16-sales-report",
				worker: "learn-mcp-step-16",
				exportName: "GenerateSalesReportWorkflow",
			}),
		},
	},
});
