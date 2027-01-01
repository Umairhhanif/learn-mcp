import type { Client } from "./db/pg";

// The parts of a policy search that need no Worker: the threshold rule, the
// vector text pgvector accepts, and the two queries. The Worker's tool and the
// eval script both import this file, so the number an eval measures is the
// number the tool really uses, not a copy that can drift.

// pgvector takes a vector as text, so numbers are joined into "[a,b,...]".
export function toVector(values: number[]): string {
  return `[${values.join(",")}]`;
}

// Below this cosine similarity a passage is not close enough to be an answer.
// The stand-in embedder's scores sit lower than bge-m3's, so it has its own
// starting point; both are tuned on the question set (evals/retrieval.json).
export function similarityThreshold(useTestEmbeddings: boolean): number {
  const fromEnv = Number(process.env.EMBEDDING_THRESHOLD);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return useTestEmbeddings ? 0.3 : 0.5;
}

// Only query is used, so the Worker's client and the script's client both fit.
export type Queryable = Pick<Client, "query">;

export type StoredPassage = {
  document_id: string;
  title: string;
  file: string;
  line: number;
  content: string;
  similarity: number;
};

// The models whose vectors are stored for this company. A search compares its
// question only with rows from the same model.
export async function storedEmbeddingModels(
  client: Queryable,
  orgId: string,
): Promise<string[]> {
  const { rows } = await client.query<{ embedding_model: string }>(
    `SELECT DISTINCT embedding_model FROM policy_passages WHERE org_id = $1`,
    [orgId],
  );
  return rows.map((row) => row.embedding_model);
}

// The company filter is explicit and row-level security holds underneath it,
// so a query that lost its WHERE clause still could not see another company.
export async function nearestPassages(
  client: Queryable,
  search: { orgId: string; vector: number[]; model: string; limit: number },
): Promise<StoredPassage[]> {
  const { rows } = await client.query<StoredPassage>(
    `SELECT p.document_id, d.title, d.file, p.line, p.content,
            1 - (p.embedding <=> $2::vector) AS similarity
       FROM policy_passages p
       JOIN policy_documents d
         ON d.org_id = p.org_id AND d.document_id = p.document_id
      WHERE p.org_id = $1 AND p.embedding_model = $3
      ORDER BY p.embedding <=> $2::vector
      LIMIT $4`,
    [search.orgId, toVector(search.vector), search.model, search.limit],
  );
  return rows;
}
