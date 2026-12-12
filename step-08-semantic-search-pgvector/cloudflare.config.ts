import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-08",
		compatibilityDate: "2026-12-11",
		entrypoint: "src/index.ts",
		env: {
			// The public URL of this Worker. Locally, .dev.vars overrides it with
			// http://localhost:8787 so the OAuth issuer matches the dev server.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-08.umairhhanif0.workers.dev"),
			// Auth data (users, sessions, OAuth clients and tokens, companies and
			// members) lives in D1, apart from the business data in Neon.
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-08-auth",
				id: "890614f1-2e86-4d17-90ba-3ca2a1e32c75",
			}),
			// Business data in Neon, reached through Hyperdrive so many short
			// tool calls share a small pool. Locally, export
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE and
			// `cf dev` connects straight to the dev branch instead.
			HYPERDRIVE: bindings.hyperdrive({
				id: "a84719d4c4084e4893a1b91a16c1c54b",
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
				id: "84590b2042d24e019dfc88f9716db19e",
				dev: {
					connectionString:
						process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??
						"postgresql://placeholder:placeholder@localhost:5432/none?sslmode=disable",
				},
			}),
			// Per-company settings cache. Every key starts with the company
			// (tenantKey), and an update deletes its key.
			COMPANY_SETTINGS: bindings.kv({
				id: "4a6a6d488c2343a9bcc6c363815e3691",
			}),
			// Embeddings for search by meaning. In tests, EMBEDDINGS=test selects
			// the deterministic stand-in, so no call leaves the machine.
			AI: bindings.ai({}),
		},
	},
});
