import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// Build a fresh server for every request. The handler calls this factory
// per request, so nothing about a request is ever kept in module scope.
function createServer() {
  const server = new McpServer(
    { name: "learn-mcp-step-01", version: "0.1.0" },
    {
      instructions:
        "Use greet to say hello to someone by name. Use get_time to find the current time, optionally in a specific timezone.",
    },
  );

  server.registerTool(
    "greet",
    {
      description:
        "Return a friendly greeting for a person. Use this when the user wants to be greeted or says hello.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .describe("The name of the person to greet"),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting to show the user"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}!`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Return the current time. Use this when the user asks what time it is, with or without a specific timezone.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .describe(
            "Optional IANA timezone name, such as Asia/Karachi or America/New_York. Omit to use the server's timezone.",
          )
          .optional(),
      }),
      outputSchema: z.object({
        timezone: z.string().describe("The timezone the time is reported in"),
        currentTime: z
          .string()
          .describe("The current time in that timezone, human-readable"),
        isoTime: z.string().describe("The current time as an ISO 8601 instant"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const now = new Date();
      let currentTime: string;
      let resolvedTimezone: string;
      try {
        resolvedTimezone =
          timezone ??
          Intl.DateTimeFormat().resolvedOptions().timeZone ??
          "UTC";
        currentTime = new Intl.DateTimeFormat("en-GB", {
          timeZone: timezone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        return {
          content: [
            {
              type: "text",
              text: `I couldn't use "${timezone}" as a timezone. Please give an IANA timezone name such as Asia/Karachi or America/New_York.`,
            },
          ],
          isError: true,
        };
      }

      return {
        content: [{ type: "text", text: currentTime }],
        structuredContent: {
          timezone: resolvedTimezone,
          currentTime,
          isoTime: now.toISOString(),
        },
      };
    },
  );

  return server;
}

// Create the handler once at module level. It holds only the stateless
// factory above; each request gets its own new McpServer from the factory.
const handler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return handler(request, env, ctx);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
