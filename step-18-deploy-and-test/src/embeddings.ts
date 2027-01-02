import { env } from "cloudflare:workers";
import {
  REAL_EMBEDDING_MODEL,
  TEST_EMBEDDING_MODEL,
  assertEmbedding,
  testEmbed,
} from "./embedding-core";

// EMBEDDINGS=test selects the deterministic stand-in (tests and CI set it in
// vitest.config.ts). Deployed, it is unset and the real model runs. The test
// runner exposes the binding on env, and a Node-style read sees it too, so
// check both rather than depend on one runtime's process.env.
export function useTestEmbeddings(): boolean {
  const binding = (env as Env & { EMBEDDINGS?: string }).EMBEDDINGS;
  return binding === "test" || process.env.EMBEDDINGS === "test";
}

// Which model made a vector. Stored beside every passage: vectors from two
// models are not comparable, so a search only reads rows from its own model.
export function embeddingModel(): string {
  return useTestEmbeddings() ? TEST_EMBEDDING_MODEL : REAL_EMBEDDING_MODEL;
}

// Embed passages and questions with the same model. A question is embedded in
// the same call shape as a passage, because similarity only means something
// when both sides come from one model's space.
export async function embed(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (useTestEmbeddings()) {
    return texts.map((text) => assertEmbedding(testEmbed(text)));
  }
  const result = await env.AI.run(REAL_EMBEDDING_MODEL, { text: texts });
  const data = (result as { data?: unknown }).data;
  if (!Array.isArray(data) || data.length !== texts.length) {
    throw new Error(
      `Workers AI returned no embeddings for ${texts.length} text(s)`,
    );
  }
  return data.map(assertEmbedding);
}
