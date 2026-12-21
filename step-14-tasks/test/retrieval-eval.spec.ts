import { afterAll, beforeAll, describe, expect, it } from "vitest";
import evalQuestions from "../evals/retrieval.json";
import { TEST_EMBEDDING_MODEL, testEmbed } from "../src/embedding-core";
import { parsePolicy } from "../src/passages";
import {
  nearestPassages,
  similarityThreshold,
} from "../src/policy-search";
import {
  judge,
  summarize,
  type EvalQuestion,
  type Outcome,
  type TopPassage,
} from "../src/retrieval-eval";
import { forTenant } from "../src/db/tenant-db";
import {
  createTestDatabase,
  setTenant,
  type TestDatabase,
} from "./helpers/test-db";

// The CI gate for retrieval (evals/retrieval.json): the same questions and the
// same judging as npm run eval:retrieval, but with the deterministic test
// embedder, so it runs in the test suite with no network and no token. If a
// change makes retrieval worse, this fails instead of the demo looking fine.
const companyOrgs = {
  shared: "org-shared",
  enterprise: "org-ent",
} as const;

type EvalFile = {
  minimums: Record<string, { foundInTopThree: number; correctAbstentions: number }>;
  questions: EvalQuestion[];
};

// Vite inlines these files at build time, so the Workers runtime needs no
// filesystem access to read them.
const policyFiles = import.meta.glob("../policies/*/*.md", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

let db: TestDatabase;
let previousDatabaseUrl: string | undefined;
const evalFile = evalQuestions as EvalFile;

async function seedPolicies(
  company: "shared" | "enterprise",
  orgId: string,
): Promise<void> {
  await setTenant(db.client, orgId);
  const prefix = `../policies/${company}/`;
  const files = Object.keys(policyFiles)
    .filter((path) => path.startsWith(prefix))
    .sort();
  for (const path of files) {
    const file = path.slice(prefix.length);
    const documentId = file.replace(/\.md$/, "");
    const parsed = parsePolicy(file, policyFiles[path]!);
    await db.client.query(
      `INSERT INTO policy_documents (org_id, document_id, title, file, version)
       VALUES ($1, $2, $3, $4, 1)`,
      [orgId, documentId, parsed.title, file],
    );
    for (const rule of parsed.rules) {
      await db.client.query(
        `INSERT INTO policy_passages
           (org_id, document_id, line, content, embedding,
            embedding_model, embedded_sha256)
         VALUES ($1, $2, $3, $4, $5::vector, $6, app_utf8_sha256($4))`,
        [
          orgId,
          documentId,
          rule.line,
          rule.content,
          `[${testEmbed(rule.content).join(",")}]`,
          TEST_EMBEDDING_MODEL,
        ],
      );
    }
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = db.connectionString;
  await seedPolicies("shared", companyOrgs.shared);
  await seedPolicies("enterprise", companyOrgs.enterprise);
});

afterAll(async () => {
  if (previousDatabaseUrl === undefined)
    Reflect.deleteProperty(process.env, "DATABASE_URL");
  else process.env.DATABASE_URL = previousDatabaseUrl;
  if (db) await db.drop();
});

describe("retrieval question set", () => {
  it("stays at or above its minimums with the test embedder", async () => {
    const threshold = similarityThreshold(true);
    const outcomes: Outcome[] = [];

    for (const company of ["shared", "enterprise"] as const) {
      const orgId = companyOrgs[company];
      const questions = evalFile.questions.filter(
        (question) => question.company === company,
      );
      const results = await forTenant(
        orgId,
        async (client) => {
          const collected: Array<{ question: EvalQuestion; top: TopPassage[]; shown: string }> = [];
          for (const question of questions) {
            const rows = await nearestPassages(client, {
              orgId,
              vector: testEmbed(question.question),
              model: TEST_EMBEDDING_MODEL,
              limit: 3,
            });
            const above = rows.filter(
              (row) => Number(row.similarity) >= threshold,
            );
            collected.push({
              question,
              top: above.map((row) => ({
                documentId: row.document_id,
                line: row.line,
              })),
              shown: rows
                .map(
                  (row) =>
                    `${row.document_id}:${row.line} (${Number(row.similarity).toFixed(3)})`,
                )
                .join(", "),
            });
          }
          return collected;
        },
        db.connectionString,
      );

      for (const { question, top, shown } of results) {
        const outcome = judge(question.expect, top);
        outcomes.push(outcome);
        // A failure prints why: the expected answer and what was nearest.
        if (!outcome.passed) {
          console.error(
            `${company}: "${question.question}" expected ${JSON.stringify(question.expect)}; nearest: ${shown}`,
          );
        }
      }
    }

    const summary = summarize(outcomes);
    const minimum = evalFile.minimums.test!;
    expect(summary.foundInTopThree).toBeGreaterThanOrEqual(
      minimum.foundInTopThree,
    );
    expect(summary.correctAbstentions).toBeGreaterThanOrEqual(
      minimum.correctAbstentions,
    );
  }, 120_000);
});
