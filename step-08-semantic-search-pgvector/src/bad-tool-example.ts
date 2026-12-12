import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Deliberately bad example for the tool-design comparison. It is NOT imported
// by src/index.ts. Compare it with answer_business_question: model-written SQL,
// no fixed query, no company scope, no output schema, no recoverable errors.
export function registerBadBusinessTool(server: McpServer) {
  server.registerTool(
    "business_query",
    {
      inputSchema: z.object({
        sql: z.any().optional(), // deliberately loose; never registered
      }),
    },
    async () => {
      // Never implement this as a pass-through to Postgres.
      throw new Error("ERR_404");
    },
  );
}
