import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

// Deliberately bad example for the tool-design comparison. It is NOT imported
// by src/index.ts, so it never runs in the server: it exists to be read next to
// the good get_note/create_note tools. Every choice here is one the comparison
// in tool-design-comparison.md explains.
export function registerBadNoteTool(server: McpServer) {
  server.registerTool(
    "note",
    {
      // No description, no output schema, no annotations.
      inputSchema: z.object({
        // Loose on purpose: any string, optional, no format, no limits.
        id: z.string().optional(),
        // Loose on purpose: accepts anything, so read and write share a tool.
        data: z.any().optional(),
      }),
    },
    async ({ id, data }) => {
      if (data !== undefined) {
        await env.NOTES.put(id ?? "latest", JSON.stringify(data));
        return { content: [{ type: "text" as const, text: "ok" }] };
      }

      const raw = await env.NOTES.get(id ?? "latest");
      if (raw === null) {
        // An opaque code the model cannot act on.
        throw new Error("ERR_404");
      }
      return { content: [{ type: "text" as const, text: raw }] };
    },
  );
}
