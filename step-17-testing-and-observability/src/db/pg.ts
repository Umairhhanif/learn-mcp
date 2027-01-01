import { env } from "cloudflare:workers";
import { Client } from "pg";
import { withSpan } from "../observability";
import { redactSecrets } from "../redact";

// Service modules need the Client type for query parameters; re-export it here
// so only src/db/ ever names the "pg" package (see ARCHITECTURE.md, R1/R4).
export type { Client } from "pg";

// Where queries go: the Hyperdrive binding in the Worker, or a scratch
// database in the tests. Hyperdrive holds the real pool, so a new Client per
// call is cheap; it never lives past one request or one transaction.
export function databaseUrl(): string {
  // Tests set DATABASE_URL to their own throwaway database. This Worker
  // declares no DATABASE_URL binding, so in production the value is empty and
  // the Hyperdrive binding is the only path to Neon.
  const testUrl = process.env.DATABASE_URL;
  if (testUrl) return testUrl;

  const value = env.HYPERDRIVE?.connectionString;
  if (!value) {
    throw new Error("HYPERDRIVE is not configured for this Worker");
  }
  return value;
}

export function newClient(connectionString: string): Client {
  const client = new Client({ connectionString });
  // Attach an error listener before connect; a dropped connection must not
  // become an unhandled error event. Only the message is logged: a Postgres
  // error can carry row values in other fields (book lesson 19.10).
  client.on("error", (error) =>
    console.error("Postgres client error:", redactSecrets(error.message)),
  );
  return client;
}

/** Run one operation with a short-lived client, outside any tenant context. */
export async function withClient<T>(
  run: (client: Client) => Promise<T>,
  connectionString = databaseUrl(),
): Promise<T> {
  // One span per short-lived Postgres client (no connection string on it).
  return withSpan("db.client", { "db.system": "postgres" }, async () => {
    const client = newClient(connectionString);
    try {
      await client.connect();
      return await run(client);
    } finally {
      await client
        .end()
        .catch((error) =>
          console.error(
            "Could not close Postgres connection:",
            error instanceof Error
              ? redactSecrets(error.message)
              : "unknown error",
          ),
        );
    }
  });
}
