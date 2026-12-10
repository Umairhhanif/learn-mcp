import { Client } from "pg";

/** Run one operation with a short-lived Postgres connection. */
export async function withPg<T>(
  operation: (client: Client) => Promise<T>,
  connectionString = process.env.DATABASE_URL,
): Promise<T> {
  if (!connectionString) throw new Error("DATABASE_URL is not set");

  const client = new Client({ connectionString });
  // Attach an error listener before connect; a dropped connection must not
  // become an unhandled error event.
  client.on("error", (error) => console.error("Postgres client error", error));

  try {
    await client.connect();
    return await operation(client);
  } finally {
    try {
      await client.end();
    } catch (error) {
      console.error("Could not close Postgres connection", error);
    }
  }
}
