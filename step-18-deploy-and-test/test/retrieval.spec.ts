import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/index";
import { TEST_EMBEDDING_MODEL, testEmbed } from "../src/embedding-core";
import type { Tenant } from "../src/tenant";
import { connectInMemory } from "./mcp-client";
import {
  createTestDatabase,
  setTenant,
  type TestDatabase,
} from "./helpers/test-db";

// Search by meaning inside one company, with the deterministic stand-in
// embedder Vitest injects (EMBEDDINGS=test), so no call leaves the machine.
// The passages below stand in for policies/shared and policies/enterprise and
// for a product description; npm run embed loads the real files the same way.
const adminA: Tenant = {
  userId: "user-a",
  orgId: "org-a",
  role: "admin",
  tier: "shared",
};
const memberA: Tenant = { ...adminA, role: "member" };
const adminB: Tenant = {
  userId: "user-b",
  orgId: "org-b",
  role: "admin",
  tier: "shared",
};

let db: TestDatabase;
let previousDatabaseUrl: string | undefined;

const vector = (values: number[]): string => `[${values.join(",")}]`;

async function seedPolicy(
  orgId: string,
  documentId: string,
  title: string,
  rules: string[],
): Promise<void> {
  await setTenant(db.client, orgId);
  await db.client.query(
    `INSERT INTO policy_documents (org_id, document_id, title, file, version)
     VALUES ($1, $2, $3, $4, 1)`,
    [orgId, documentId, title, `${documentId}.md`],
  );
  for (const [index, content] of rules.entries()) {
    await db.client.query(
      `INSERT INTO policy_passages
         (org_id, document_id, line, content, embedding,
          embedding_model, embedded_sha256)
       VALUES ($1, $2, $3, $4, $5::vector, $6, app_utf8_sha256($4))`,
      [
        orgId,
        documentId,
        index + 1,
        content,
        vector(testEmbed(content)),
        TEST_EMBEDDING_MODEL,
      ],
    );
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = db.connectionString;

  await seedPolicy("org-a", "discounts", "Discounts", [
    "1. A new customer may get up to 15% off their first order.",
    "2. Any discount above 5,000 USD needs a sales manager's approval first.",
  ]);
  // B is on the same shared tables, so only the explicit company filter and
  // row-level security can keep this row out of A's search.
  await seedPolicy("org-b", "discounts", "Discounts", [
    "1. A new customer may get up to 40% off and B-only secret refund terms apply.",
  ]);

  await setTenant(db.client, "org-a");
  await db.client.query(
    `INSERT INTO categories (org_id, category_id, category_name)
     VALUES ('org-a', 'category-1', 'Beverages')`,
  );
  const description = "Fresh dairy milk, kept refrigerated in cold storage.";
  await db.client.query(
    `INSERT INTO products
       (org_id, product_id, product_name, category_id, unit_price,
        description, description_embedding, description_embedding_model)
     VALUES ('org-a', 'product-1', 'Milk', 'category-1', 2.50, $1, $2::vector, $3)`,
    [description, vector(testEmbed(description)), TEST_EMBEDDING_MODEL],
  );
});

afterAll(async () => {
  if (previousDatabaseUrl === undefined)
    Reflect.deleteProperty(process.env, "DATABASE_URL");
  else process.env.DATABASE_URL = previousDatabaseUrl;
  if (db) await db.drop();
});

describe("search_sales_policy", () => {
  it("finds the right rule and cites its document and line", async () => {
    const client = await connectInMemory(createServer(adminA));
    try {
      const reply = await client.rpc("tools/call", {
        name: "search_sales_policy",
        arguments: { question: "What discount does a new customer get?" },
      });
      const result = (reply.result ?? {}) as {
        isError?: boolean;
        structuredContent?: {
          abstained?: boolean;
          passages?: Array<{
            documentId: string;
            title: string;
            line: number;
            content: string;
          }>;
        };
      };
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent?.abstained).toBe(false);
      const [first] = result.structuredContent?.passages ?? [];
      expect(first?.documentId).toBe("discounts");
      expect(first?.title).toBe("Discounts");
      expect(first?.line).toBe(1);
      expect(first?.content).toContain("15%");
    } finally {
      await client.close();
    }
  });

  it("abstains when no passage is close enough", async () => {
    const client = await connectInMemory(createServer(adminA));
    try {
      const reply = await client.rpc("tools/call", {
        name: "search_sales_policy",
        arguments: { question: "Do you accept payment in gold coins?" },
      });
      const result = (reply.result ?? {}) as {
        structuredContent?: { abstained?: boolean; passages?: unknown[] };
      };
      expect(result.structuredContent?.abstained).toBe(true);
      expect(result.structuredContent?.passages).toEqual([]);
      expect(JSON.stringify(reply)).toContain("do not cover");
    } finally {
      await client.close();
    }
  });

  it("never returns another company's passage, even on shared tables", async () => {
    const question = "new customer 40% off B-only secret refund terms";
    // B's row exists and B can find it: the data is in the same database.
    const b = await connectInMemory(createServer(adminB));
    try {
      const reply = await b.rpc("tools/call", {
        name: "search_sales_policy",
        arguments: { question },
      });
      const result = (reply.result ?? {}) as {
        structuredContent?: { passages?: Array<{ content: string }> };
      };
      // The question echoes B's words, so check the returned passage itself.
      expect(result.structuredContent?.passages?.[0]?.content).toContain("40%");
    } finally {
      await b.close();
    }

    // A asks the same thing. The vector is close to B's row, but the company
    // filter and row-level security still hide it.
    const a = await connectInMemory(createServer(adminA));
    try {
      const reply = await a.rpc("tools/call", {
        name: "search_sales_policy",
        arguments: { question },
      });
      const result = (reply.result ?? {}) as {
        structuredContent?: {
          abstained?: boolean;
          passages?: Array<{ content: string }>;
        };
      };
      expect(result.structuredContent?.abstained).toBe(true);
      const passages = JSON.stringify(result.structuredContent?.passages ?? []);
      expect(passages).not.toContain("40%");
      expect(passages).not.toContain("B-only");
      expect(passages).not.toContain("secret refund");
    } finally {
      await a.close();
    }
  });
});

describe("find_products", () => {
  it("finds a product from a description of the need", async () => {
    const client = await connectInMemory(createServer(adminA));
    try {
      const reply = await client.rpc("tools/call", {
        name: "find_products",
        arguments: { query: "cold storage for milk" },
      });
      const result = (reply.result ?? {}) as {
        structuredContent?: {
          abstained?: boolean;
          products?: Array<{ productId: string; productName: string }>;
        };
      };
      expect(result.structuredContent?.abstained).toBe(false);
      expect(result.structuredContent?.products?.[0]?.productId).toBe(
        "product-1",
      );
      expect(result.structuredContent?.products?.[0]?.productName).toBe("Milk");
    } finally {
      await client.close();
    }
  });

  it("abstains when nothing in the catalog fits", async () => {
    const client = await connectInMemory(createServer(adminA));
    try {
      const reply = await client.rpc("tools/call", {
        name: "find_products",
        arguments: { query: "industrial welding equipment" },
      });
      const result = (reply.result ?? {}) as {
        structuredContent?: { abstained?: boolean; products?: unknown[] };
      };
      expect(result.structuredContent?.abstained).toBe(true);
      expect(result.structuredContent?.products).toEqual([]);
    } finally {
      await client.close();
    }
  });
});

describe("add_policy_document", () => {
  it("refuses a member without changing anything", async () => {
    const client = await connectInMemory(createServer(memberA));
    try {
      const reply = await client.rpc("tools/call", {
        name: "add_policy_document",
        arguments: {
          documentId: "warranty",
          text: "# Warranty\n\n1. All goods carry a 12 month warranty.",
        },
      });
      const result = (reply.result ?? {}) as { isError?: boolean };
      expect(result.isError).toBe(true);
      expect(JSON.stringify(reply)).toContain("Only a company admin");
    } finally {
      await client.close();
    }
    const rows = await db.client.query(
      "SELECT 1 FROM policy_documents WHERE org_id = 'org-a' AND document_id = 'warranty'",
    );
    expect(rows.rowCount).toBe(0);
  });

  it("splits an admin's document, then replaces it on the next save", async () => {
    const client = await connectInMemory(createServer(adminA));
    try {
      const first = await client.rpc("tools/call", {
        name: "add_policy_document",
        arguments: {
          documentId: "warranty",
          text: "# Warranty\n\n1. All goods carry a 12 month warranty.\n2. Warranty claims need the original invoice.",
        },
      });
      const firstResult = (first.result ?? {}) as {
        isError?: boolean;
        structuredContent?: {
          title?: string;
          passages?: number;
          replacedPrevious?: boolean;
        };
      };
      expect(firstResult.isError).toBeFalsy();
      expect(firstResult.structuredContent?.title).toBe("Warranty");
      expect(firstResult.structuredContent?.passages).toBe(2);
      expect(firstResult.structuredContent?.replacedPrevious).toBe(false);

      // Saving the same documentId again replaces its passages, not appends.
      const second = await client.rpc("tools/call", {
        name: "add_policy_document",
        arguments: {
          documentId: "warranty",
          text: "# Warranty\n\n1. Warranty claims need the original invoice within 12 months.",
        },
      });
      const secondResult = (second.result ?? {}) as {
        structuredContent?: { passages?: number; replacedPrevious?: boolean };
      };
      expect(secondResult.structuredContent?.passages).toBe(1);
      expect(secondResult.structuredContent?.replacedPrevious).toBe(true);

      const search = await client.rpc("tools/call", {
        name: "search_sales_policy",
        arguments: { question: "warranty claim invoice" },
      });
      const found = (search.result ?? {}) as {
        structuredContent?: {
          abstained?: boolean;
          passages?: Array<{ documentId: string; line: number }>;
        };
      };
      expect(found.structuredContent?.abstained).toBe(false);
      expect(found.structuredContent?.passages?.[0]?.documentId).toBe("warranty");
      // The text starts with the heading (line 1) and a blank line, so the
      // rule really is line 3: a citation must match the document on screen.
      expect(found.structuredContent?.passages?.[0]?.line).toBe(3);
    } finally {
      await client.close();
    }
  });
});
