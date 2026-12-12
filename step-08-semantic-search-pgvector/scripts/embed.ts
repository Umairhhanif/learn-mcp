import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import { parsePolicy } from "../src/passages.ts";
import { embedTexts, modelName } from "./node-embeddings.ts";

// Loads each company's sales policies as passages with embeddings.
//   npm run embed                 real model, through Workers AI's REST API
//   EMBEDDINGS=test npm run embed  deterministic stand-in, no network
// Reads .dev.vars; never prints a token or a vector.

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set (see .dev.vars)`);
  return value;
}

type Company = {
  label: string;
  orgId: string;
  connectionString: string;
};

// The shared-tier company's data is in the shared database; the enterprise
// company's is in its own. The loader writes to each directly, as the owner.
const companies: Company[] = [
  {
    label: "shared",
    orgId: required("POLICY_COMPANY_SHARED"),
    connectionString: required("DATABASE_URL_UNPOOLED"),
  },
  {
    label: "enterprise",
    orgId: required("POLICY_COMPANY_ENTERPRISE"),
    connectionString: required("ENTERPRISE_DATABASE_URL_UNPOOLED"),
  },
];

for (const company of companies) {
  const directory = join(process.cwd(), "policies", company.label);
  const files = (await readdir(directory))
    .filter((name) => name.endsWith(".md"))
    .sort();
  if (files.length === 0) throw new Error(`No policy files in ${directory}`);

  const client = new Client({ connectionString: company.connectionString });
  client.on("error", (error) =>
    console.error("Postgres client error", error.message),
  );

  try {
    await client.connect();
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      company.orgId,
    ]);

    for (const file of files) {
      const documentId = file.replace(/\.md$/, "");
      const parsed = parsePolicy(
        file,
        await readFile(join(directory, file), "utf8"),
      );
      const vectors = await embedTexts(
        parsed.rules.map((rule) => rule.content),
      );

      // Replace the previous version of this document; its passages cascade.
      await client.query(
        "DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2",
        [company.orgId, documentId],
      );
      await client.query(
        `INSERT INTO policy_documents
           (org_id, document_id, title, file, version)
         VALUES ($1, $2, $3, $4, 1)`,
        [company.orgId, documentId, parsed.title, file],
      );

      for (const [index, rule] of parsed.rules.entries()) {
        await client.query(
          `INSERT INTO policy_passages
             (org_id, document_id, line, content, embedding,
              embedding_model, embedded_sha256)
           VALUES ($1, $2, $3, $4, $5::vector, $6, app_utf8_sha256($4))`,
          [
            company.orgId,
            documentId,
            rule.line,
            rule.content,
            `[${vectors[index]!.join(",")}]`,
            modelName(),
          ],
        );
      }
      console.log(
        `${company.label}/${documentId}: ${parsed.rules.length} passage(s), model ${modelName()}`,
      );
    }

    // Products carry a written description, and find_products searches it by
    // meaning. Embed every description that has no vector yet, or whose vector
    // came from another model: two models' vectors are not comparable.
    const pending = await client.query<{ product_id: string; description: string }>(
      `SELECT product_id, description
         FROM products
        WHERE description IS NOT NULL
          AND (description_embedding IS NULL
               OR description_embedding_model IS DISTINCT FROM $1)`,
      [modelName()],
    );
    if (pending.rows.length > 0) {
      const vectors = await embedTexts(pending.rows.map((row) => row.description));
      for (const [index, row] of pending.rows.entries()) {
        await client.query(
          `UPDATE products
              SET description_embedding = $2::vector,
                  description_embedding_model = $3
            WHERE product_id = $1`,
          [row.product_id, `[${vectors[index]!.join(",")}]`, modelName()],
        );
      }
    }
    console.log(
      `${company.label}/products: ${pending.rows.length} description(s) embedded, model ${modelName()}`,
    );

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
}
