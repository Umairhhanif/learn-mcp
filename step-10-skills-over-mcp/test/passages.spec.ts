import { describe, expect, it } from "vitest";
import { parsePolicy } from "../src/passages";

const policy = `# Discounts

1. A new customer may get up to 15% off their first order.

2. Any discount above 5,000 USD needs approval first.
`;

describe("parsePolicy", () => {
  it("takes the title from the heading", () => {
    expect(parsePolicy("discounts.md", policy).title).toBe("Discounts");
  });

  it("makes one passage per rule, with the rule's real line numbers", () => {
    const { rules } = parsePolicy("discounts.md", policy);
    expect(rules).toEqual([
      {
        line: 3,
        content: "1. A new customer may get up to 15% off their first order.",
      },
      {
        line: 5,
        content: "2. Any discount above 5,000 USD needs approval first.",
      },
    ]);
  });

  it("falls back to the file name when there is no heading", () => {
    expect(parsePolicy("notes.md", "Just a rule.").title).toBe("notes.md");
  });
});
