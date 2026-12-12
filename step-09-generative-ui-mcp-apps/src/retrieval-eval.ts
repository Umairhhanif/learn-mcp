// Judging the retrieval question set. Pure code, so the eval script (a real
// measured run) and the test suite (the CI gate with the test embedder) score
// answers the same way.

export type Expected = { documentId: string; line: number } | "abstain";

export type EvalQuestion = {
  company: "shared" | "enterprise";
  question: string;
  expect: Expected;
};

export type TopPassage = { documentId: string; line: number };

export type Outcome = {
  // found: an answerable question; abstained: an off-topic one.
  kind: "found" | "abstained";
  passed: boolean;
};

export function judge(expect: Expected, top: TopPassage[]): Outcome {
  if (expect === "abstain") {
    // Abstaining is correct only when the search returned nothing above the
    // threshold: one wrong passage would hand the model a wrong answer.
    return { kind: "abstained", passed: top.length === 0 };
  }
  return {
    kind: "found",
    passed: top.some(
      (passage) =>
        passage.documentId === expect.documentId && passage.line === expect.line,
    ),
  };
}

export type Summary = {
  foundInTopThree: number;
  correctAbstentions: number;
  foundCount: number;
  abstainCount: number;
};

export function summarize(outcomes: Outcome[]): Summary {
  const found = outcomes.filter((outcome) => outcome.kind === "found");
  const abstained = outcomes.filter((outcome) => outcome.kind === "abstained");
  const ratio = (items: Outcome[]): number =>
    items.length === 0
      ? 1
      : items.filter((item) => item.passed).length / items.length;
  return {
    foundInTopThree: ratio(found),
    correctAbstentions: ratio(abstained),
    foundCount: found.length,
    abstainCount: abstained.length,
  };
}
