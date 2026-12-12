import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import {
  nearestPassages,
  similarityThreshold,
} from "../src/policy-search.ts";
import {
  judge,
  summarize,
  type EvalQuestion,
  type TopPassage,
} from "../src/retrieval-eval.ts";
import { embedTexts, modelName, useTestModel } from "./node-embeddings.ts";

// Measures retrieval on the question set (evals/retrieval.json) against the
// loaded companies, and fails when either number drops below its minimum.
//   npm run eval:retrieval             real model (bge-m3)
//   EMBEDDINGS=test npm run eval:...    test embedder; the database must have
//                                      been loaded with it too (npm run embed)
// Reads .dev.vars; never prints a token or a vector.

const root = process.cwd();
const useTest = useTestModel();
const mode = useTest ? "test" : "real";
const threshold = similarityThreshold(useTest);

type EvalFile = {
  minimums: Record<string, { foundInTopThree: number; correctAbstentions: number }>;
  questions: EvalQuestion[];
};

const file = JSON.parse(
  await readFile(join(root, "evals", "retrieval.json"), "utf8"),
) as EvalFile;

if (!file.minimums[mode]) throw new Error(`No minimums for the ${mode} mode`);
if (!Array.isArray(file.questions) || file.questions.length === 0) {
  throw new Error("evals/retrieval.json has no questions");
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set (see .dev.vars)`);
  return value;
}

// Where each company's passages live, read once per company.
const companies = {
  shared: {
    orgId: required("POLICY_COMPANY_SHARED"),
    connectionString: process.env.DATABASE_URL_UNPOOLED ?? required("DATABASE_URL"),
  },
  enterprise: {
    orgId: required("POLICY_COMPANY_ENTERPRISE"),
    connectionString:
      process.env.ENTERPRISE_DATABASE_URL_UNPOOLED ??
      required("ENTERPRISE_DATABASE_URL"),
  },
};

const outcomes = [];
const model = modelName();
console.log(
  `Measuring ${file.questions.length} question(s) with ${model}, threshold ${threshold}`,
);

for (const name of ["shared", "enterprise"] as const) {
  const questions = file.questions.filter((question) => question.company === name);
  if (questions.length === 0) continue;
  const company = companies[name];
  const vectors = await embedTexts(questions.map((question) => question.question));

  const client = new Client({ connectionString: company.connectionString });
  client.on("error", (error) =>
    console.error("Postgres client error", error.message),
  );
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      company.orgId,
    ]);

    for (const [index, question] of questions.entries()) {
      const rows = await nearestPassages(client, {
        orgId: company.orgId,
        vector: vectors[index]!,
        model,
        limit: 3,
      });
      const above = rows.filter((row) => Number(row.similarity) >= threshold);
      const top: TopPassage[] = above.map((row) => ({
        documentId: row.document_id,
        line: row.line,
      }));
      const outcome = judge(question.expect, top);
      outcomes.push(outcome);

      // Each nearest passage with its score, so a miss is easy to read and the
      // threshold is easy to tune.
      const shown = rows
        .map(
          (row) =>
            `${row.document_id}:${row.line} (${Number(row.similarity).toFixed(3)}${Number(row.similarity) >= threshold ? "" : ", below"})`,
        )
        .join(", ");
      const expected =
        question.expect === "abstain"
          ? "abstain"
          : `${question.expect.documentId}:${question.expect.line}`;
      console.log(
        `${outcome.passed ? "PASS" : "FAIL"} ${name} [${expected}] ${question.question}\n     top: ${shown || "none"}`,
      );
    }

    await client.query("ROLLBACK");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
}

const summary = summarize(outcomes);
const minimum = file.minimums[mode]!;
const percent = (value: number): string => `${Math.round(value * 100)}%`;
console.log(
  `\nfound in top three: ${percent(summary.foundInTopThree)} of ${summary.foundCount}` +
    `\ncorrect abstentions: ${percent(summary.correctAbstentions)} of ${summary.abstainCount}` +
    `\nminimums (${mode}): ${percent(minimum.foundInTopThree)} / ${percent(minimum.correctAbstentions)}`,
);

const dropped =
  summary.foundInTopThree < minimum.foundInTopThree ||
  summary.correctAbstentions < minimum.correctAbstentions;
if (dropped) {
  console.error("Retrieval dropped below its minimums.");
  process.exitCode = 1;
}
