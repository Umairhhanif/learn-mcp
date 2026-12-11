import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-10",
		entrypoint: "src/index.ts",
		env: {
			// The public URL of this Worker. Locally, .dev.vars overrides it with
			// http://localhost:8787 so the OAuth issuer matches the dev server.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-06.umairhhanif0.workers.dev"),
			// Auth data (users, sessions, OAuth clients and tokens, companies and
			// members) lives in D1, apart from the business data in Neon.
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-06-auth",
				id: "9cbb9076-85ff-45ac-83e4-d67f423d5e2c",
			}),
			// Business data in Neon, reached through Hyperdrive so many short
			// tool calls share a small pool. Locally, export
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE and
			// `cf dev` connects straight to the dev branch instead.
			HYPERDRIVE: bindings.hyperdrive({
				id: "6f5809fd435a405abe9726800465f9d7",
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
		},
	},
});
