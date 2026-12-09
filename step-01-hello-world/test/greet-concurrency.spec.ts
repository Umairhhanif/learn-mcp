import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type JsonRpcMessage = {
  id?: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: { greeting?: string };
  };
};

// The handler answers POSTs with an SSE stream, so pull the JSON out of the
// `data:` lines before checking it.
function parseSseMessages(body: string): JsonRpcMessage[] {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice("data: ".length)) as JsonRpcMessage);
}

describe("greet under concurrency", () => {
  it("gives each of 20 concurrent calls its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Learner ${i + 1}`);

    const responses = await Promise.all(
      names.map(async (name, i) => {
        const id = i + 1;
        const response = await exports.default.fetch("https://example.com/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: "greet", arguments: { name } },
          }),
        });

        if (response.status !== 200) {
          throw new Error(
            `Unexpected ${response.status}: ${await response.text()}`,
          );
        }
        return { name, id, messages: parseSseMessages(await response.text()) };
      }),
    );

    for (const { name, id, messages } of responses) {
      expect(messages).toHaveLength(1);
      const [message] = messages;
      // Each reply belongs to its own request and carries its own name.
      expect(message.id).toBe(id);
      expect(message.result?.content?.[0]?.text).toBe(`Hello, ${name}!`);
      expect(message.result?.structuredContent?.greeting).toBe(
        `Hello, ${name}!`,
      );
    }
  });
});
