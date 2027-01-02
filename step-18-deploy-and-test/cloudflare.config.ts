import { bindings, defineConfig, exports, triggers } from "cf/config";

// Every environment gets its own Worker name, bindings, Durable Objects,
// Queues, Workflow and rate-limit namespace, so a job from one environment can
// never consume or overwrite another's data. Binding names stay identical so
// the same source code runs everywhere.
type EnvironmentName = "dev" | "staging" | "production";

type EnvironmentResources = {
	workerName: string;
	publicUrl: string;
	isLocal: boolean;
	authDb: { name: string; id: string };
	companySettingsKvId: string;
	hyperdriveId: string;
	hyperdriveEnterpriseId: string;
	pageRateLimitNamespace: string;
};

const ENVIRONMENTS: Record<EnvironmentName, EnvironmentResources> = {
	dev: {
		workerName: "learn-mcp-step-18-dev",
		publicUrl: "http://localhost:8787",
		isLocal: true,
		authDb: {
			name: "learn-mcp-step-18-dev-auth",
			id: "6c36b525-36b4-4634-aab2-9e4ca2a93cc6",
		},
		companySettingsKvId: "b44a24a5a66d4c2b807e75e4d1871f67",
		hyperdriveId: "abbaaf9f13a341a3b195bbd3f02e3e7f",
		hyperdriveEnterpriseId: "a149348ddbff4c338cb3837756641c16",
		pageRateLimitNamespace: "1001801",
	},
	staging: {
		workerName: "learn-mcp-step-18-staging",
		publicUrl: "https://learn-mcp-step-18-staging.umairhhanif03.workers.dev",
		isLocal: false,
		authDb: {
			name: "learn-mcp-step-18-staging-auth",
			id: "0f7ae09f-81f8-41b4-b628-8f91fb408967",
		},
		companySettingsKvId: "86faf3de7c57423581e82575951c02bf",
		hyperdriveId: "92d5a5642a2544858a0a48314dd309a0",
		hyperdriveEnterpriseId: "4eca622c6bbf4b94a0cb27bdbf8e5994",
		pageRateLimitNamespace: "1001802",
	},
	production: {
		workerName: "learn-mcp-step-18",
		publicUrl: "https://learn-mcp-step-18.umairhhanif03.workers.dev",
		isLocal: false,
		authDb: {
			name: "learn-mcp-step-18-auth",
			id: "6c589bd4-8d05-4ee0-b7f9-20249cc051af",
		},
		companySettingsKvId: "3fc3b669cecd42ca9338c13d40995494",
		hyperdriveId: "cc0ed0ed6a3b4cefb0c3de4c3b1c5539",
		hyperdriveEnterpriseId: "203ff8e47a884d9abd9bc6b3f7f4105c",
		pageRateLimitNamespace: "10018",
	},
};

// Vite defaults to development for `cf dev` and production for `cf build`,
// and Vitest defaults to test. Treat every non-deploy mode as local dev so
// tests and type generation never read staging or production resources, and
// reject unknown modes instead of silently picking an environment.
function environmentForMode(mode: string | undefined): EnvironmentResources {
	switch (mode) {
		case "production":
			return ENVIRONMENTS.production;
		case "staging":
			return ENVIRONMENTS.staging;
		case "development":
		case "test":
		case "dev":
		case undefined:
			return ENVIRONMENTS.dev;
		default:
			throw new Error(
				`Unknown mode "${mode}". Use production, staging, dev, development, test or no mode.`,
			);
	}
}

export default defineConfig(({ mode }) => {
	const environment = environmentForMode(mode);
	const orderImportsQueue = `${environment.workerName}-order-imports`;
	const eventsQueue = `${environment.workerName}-events`;
	const workflowName = `${environment.workerName}-sales-report`;
	const deadLetterQueue = (queue: string) => `${queue}-dlq`;

	return {
		worker: {
			name: environment.workerName,
			// Newest date the installed workerd supports (2027-01-02 is not yet
			// accepted by the runtime binary).
			compatibilityDate: "2026-12-31",
			entrypoint: "src/index.ts",
			// Prompt 5: Workers Logs and traces. Every tool call logs one JSON line
			// and custom spans cover database, queue and workflow work. Both are
			// stored by Cloudflare so they can be queried in the dashboard or with
			// `cf observability tail` / `cf o11y`.
			observability: {
				logs: { enabled: true, invocationLogs: true, persist: true },
				traces: { enabled: true, headSamplingRate: 1, persist: true },
			},
			// The queue consumers live in this same Worker (its queue() handler).
			// Queue and Workflow names are per environment because a queue has one
			// consumer and Workflow names are unique across the whole account.
			triggers: [
				triggers.queue({
					name: orderImportsQueue,
					// Consume up to 10 messages (each one a batch of 50 rows) per
					// invocation, waiting at most 5 seconds to fill a batch, so a
					// small import does not sit waiting for a full batch.
					maxBatchSize: 10,
					maxBatchTimeout: 5,
					// A message that keeps failing is retried 3 times, then moved
					// to the dead-letter queue instead of being deleted.
					maxRetries: 3,
					deadLetterQueue: deadLetterQueue(orderImportsQueue),
				}),
				// The dead-letter queue needs its own consumer, or messages that ran
				// out of retries sit there until they expire and the import never
				// finishes. This handler marks their rows failed with a reason.
				triggers.queue({
					name: deadLetterQueue(orderImportsQueue),
					maxBatchSize: 10,
					maxBatchTimeout: 5,
				}),
				// Events published from the transactional outbox. Each message is
				// one event occurrence with its tenant envelope; the consumer fans it
				// out to that company's subscribers only.
				triggers.queue({
					name: eventsQueue,
					maxBatchSize: 10,
					maxBatchTimeout: 5,
					maxRetries: 3,
					deadLetterQueue: deadLetterQueue(eventsQueue),
				}),
				triggers.queue({
					name: deadLetterQueue(eventsQueue),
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
				// manager's approval. The name is per environment because Workflow
				// names are unique across the whole account.
				GenerateSalesReportWorkflow: exports.workflow({
					name: workflowName,
				}),
			},
			env: {
				// The public URL of this Worker. Locally, .dev.vars overrides it with
				// http://localhost:8787 so the OAuth issuer matches the dev server.
				BETTER_AUTH_URL: bindings.text(environment.publicUrl),
				// Auth data (users, sessions, OAuth clients and tokens, companies and
				// members) lives in D1, apart from the business data in Neon.
				AUTH_DB: bindings.d1(environment.authDb),
				// Business data in Neon, reached through Hyperdrive so many short
				// tool calls share a small pool. Locally, export
				// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE (or put it
				// in .env) and `cf dev` connects straight to the dev branch instead.
				// Query caching is off on every config (Hyperdrive config is per env).
				HYPERDRIVE: bindings.hyperdrive({
					id: environment.hyperdriveId,
					// Only local builds keep a dev connection string. Staging and
					// production artifacts must never embed the dev password.
					...(environment.isLocal
						? {
								dev: {
									// The placeholder fails loudly instead of reaching a
									// stranger's database when that variable is missing.
									connectionString:
										process.env
											.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
										"postgresql://placeholder:placeholder@localhost:5432/none?sslmode=disable",
								},
							}
						: {}),
				}),
				// The enterprise tier's own Neon database, behind its own Hyperdrive
				// config (query caching off, like the shared one). The tenant router
				// picks it from the tenants table; no tool knows it exists.
				HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
					id: environment.hyperdriveEnterpriseId,
					...(environment.isLocal
						? {
								dev: {
									connectionString:
										process.env
											.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??
										"postgresql://placeholder:placeholder@localhost:5432/none?sslmode=disable",
								},
							}
						: {}),
				}),
				// Per-company settings cache. Every key starts with the company
				// (tenantKey), and an update deletes its key.
				COMPANY_SETTINGS: bindings.kv({
					id: environment.companySettingsKvId,
				}),
				// Embeddings for search by meaning. In tests, EMBEDDINGS=test selects
				// the deterministic stand-in, so no call leaves the machine.
				AI: bindings.ai({}),
				// One Durable Object per signed-in user. Tool code never takes an
				// object name from input: it is built from the verified company and
				// user IDs (tenantObjectName).
				USER_STATE: bindings.durableObject({
					worker: environment.workerName,
					exportName: "UserState",
				}),
				// One Durable Object per company for event subscriptions and the
				// duplicate-delivery record. Named from the verified company ID.
				COMPANY_EVENTS: bindings.durableObject({
					worker: environment.workerName,
					exportName: "CompanyEvents",
				}),
				// Per-IP limit for the public OAuth pages (sign-in, consent, company
				// choice, invitations, SSO). Checked at the top of fetch() before any
				// page handler runs; 60 page requests per minute per connecting IP.
				// /api/auth/*, /.well-known/* and /mcp are not counted here.
				PAGE_RATE_LIMIT: bindings.rateLimit({
					namespace: environment.pageRateLimitNamespace,
					simple: { limit: 60, period: 60 },
				}),
				// Producer side of the events queue: the outbox publisher sends one
				// occurrence per message (with its tenant envelope) here.
				EVENTS: bindings.queue({
					name: eventsQueue,
				}),
				// Producer side of the import queue: bulk_import_orders sends the
				// batches here and the queue() handler above consumes them. Each
				// message carries the tenant envelope, never a company from CSV data.
				ORDER_IMPORTS: bindings.queue({
					name: orderImportsQueue,
				}),
				// Durable sales report jobs: tools create instances here and check
				// their status through the same Worker export declared above.
				REPORT_WORKFLOW: bindings.workflow({
					name: workflowName,
					worker: environment.workerName,
					exportName: "GenerateSalesReportWorkflow",
				}),
			},
		},
	};
});
