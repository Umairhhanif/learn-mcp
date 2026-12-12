import { describe, expect, it } from "vitest";
import {
  EMBEDDING_DIMENSIONS,
  assertEmbedding,
  testEmbed,
} from "../src/embedding-core";

function cosine(a: number[], b: number[]): number {
  return a.reduce((sum, value, index) => sum + value * b[index]!, 0);
}

describe("test embedder", () => {
  it("returns 1024 finite numbers, normalised, the same for the same text", () => {
    const first = testEmbed("discount for a new customer");
    expect(first).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(first.every((value) => Number.isFinite(value))).toBe(true);
    expect(testEmbed("discount for a new customer")).toEqual(first);
    const norm = Math.sqrt(first.reduce((sum, value) => sum + value * value, 0));
    expect(norm).toBeCloseTo(1, 10);
  });

  it("puts texts that share words closer than unrelated ones", () => {
    const question = testEmbed("discount for a new customer");
    const related = testEmbed("a new customer may get a discount");
    const unrelated = testEmbed("returns of opened goods with a receipt");
    expect(cosine(question, related)).toBeGreaterThan(
      cosine(question, unrelated),
    );
  });

  it("rejects vectors of the wrong shape", () => {
    expect(() => assertEmbedding([1, 2, 3])).toThrow(/1024/);
    expect(() => assertEmbedding(new Array(1024).fill("x"))).toThrow(
      /finite number/,
    );
  });
});
