// The parts of embedding that need no Worker and no network: the model names,
// the dimension check and the deterministic test embedder. The Worker's AI
// call lives in embeddings.ts, and the Node loader (scripts/embed.ts) calls
// the REST API; both import this file, so tests, CI and a test-mode load agree
// on exactly the same vectors.

export const EMBEDDING_DIMENSIONS = 1024;
export const REAL_EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const TEST_EMBEDDING_MODEL = "test-lexicon-v1";

// A vector column's type must match the model: vector(1024) here. Anything
// else is a setup mistake, so it fails loudly instead of storing bad numbers.
export function assertEmbedding(value: unknown): number[] {
  if (!Array.isArray(value) || value.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Expected an embedding of ${EMBEDDING_DIMENSIONS} numbers, got ${
        Array.isArray(value) ? value.length : typeof value
      }`,
    );
  }
  for (const entry of value) {
    if (typeof entry !== "number" || !Number.isFinite(entry)) {
      throw new Error("Embedding contains a value that is not a finite number");
    }
  }
  return value as number[];
}

// Deterministic and offline. Words are hashed to positions and counted, then
// the vector is normalised, so texts that share words point the same way.
// It shows that retrieval is wired correctly (the company, the citation, the
// threshold); it cannot show how good a real model is.
export function testEmbed(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const word of words) {
    vector[fnv1a(word) % EMBEDDING_DIMENSIONS]! += 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return norm === 0 ? vector : vector.map((value) => value / norm);
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}
