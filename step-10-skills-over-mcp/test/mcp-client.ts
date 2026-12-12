import {
  InMemoryTransport,
  type JSONRPCMessage,
  type JSONRPCNotification,
  type JSONRPCRequest,
  type McpServer,
} from "@modelcontextprotocol/server";

type Reply = {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
};

// Drive a server over an in-memory transport, the way a client would, so the
// tests exercise the real tool, resource and prompt handlers. No OAuth here:
// createServer already received its tenant, which is what the token would set.
export async function connectInMemory(server: McpServer) {
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  const replies = new Map<number, (reply: Reply) => void>();

  client.onmessage = (message) => {
    const reply = message as Reply;
    if (typeof reply.id === "number") replies.get(reply.id)?.(reply);
  };
  await client.start();
  await server.connect(serverSide);

  let nextId = 1;
  function rpc(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Reply> {
    const id = nextId++;
    return new Promise((resolve) => {
      replies.set(id, resolve);
      const request: JSONRPCRequest = {
        jsonrpc: "2.0",
        id,
        method,
        params,
      };
      void client.send(request as JSONRPCMessage);
    });
  }

  // The normal MCP handshake, then a no-op notification.
  await rpc("initialize", {
    protocolVersion: "2026-07-28",
    capabilities: {},
    clientInfo: { name: "vitest", version: "0.0.0" },
  });
  const initialized: JSONRPCNotification = {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  };
  await client.send(initialized as JSONRPCMessage);

  return {
    rpc,
    close: () => client.close(),
  };
}
