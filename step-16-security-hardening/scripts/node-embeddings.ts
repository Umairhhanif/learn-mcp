import {
  REAL_EMBEDDING_MODEL,
  TEST_EMBEDDING_MODEL,
  assertEmbedding,
  testEmbed,
} from "../src/embedding-core.ts";

// Embedding from Node, shared by the scripts that run on the learner's machine
// (npm run embed, npm run eval:retrieval).
//   real: Workers AI's REST API, with WORKERS_AI_API_TOKEN from .dev.vars
//   test: the deterministic stand-in, no token and no network
// Never prints a token or a vector.

export function useTestModel(): boolean {
  return process.env.EMBEDDINGS === "test";
}

export function modelName(): string {
  return useTestModel() ? TEST_EMBEDDING_MODEL : REAL_EMBEDDING_MODEL;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set (see .dev.vars)`);
  return value;
}

// The AI binding exists only inside the Worker, so a Node script uses the REST
// API. The token is named WORKERS_AI_API_TOKEN because cf reads
// CLOUDFLARE_API_TOKEN for deploys and must not pick this one up.
export async function embedTexts(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (useTestModel()) {
    return texts.map((text) => assertEmbedding(testEmbed(text)));
  }
  const accountId = required("CLOUDFLARE_ACCOUNT_ID");
  const token = required("WORKERS_AI_API_TOKEN");
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${REAL_EMBEDDING_MODEL}`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: texts }),
    },
  );
  if (!response.ok) {
    throw new Error(`Workers AI answered ${response.status}`);
  }
  const body = (await response.json()) as { result?: { data?: unknown } };
  const data = body.result?.data;
  if (!Array.isArray(data) || data.length !== texts.length) {
    throw new Error(
      `Workers AI returned no embeddings for ${texts.length} text(s)`,
    );
  }
  return data.map(assertEmbedding);
}
