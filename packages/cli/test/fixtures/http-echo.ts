/** Stateless Streamable HTTP MCP server on the host, reachable from containers. */
export async function startHttpEcho() {
  const server = Bun.serve({
    port: 0,
    hostname: "0.0.0.0",
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const m = (await request.json()) as {
        id?: number;
        method: string;
        params?: { protocolVersion?: string; arguments?: { text?: string } };
      };
      if (m.id === undefined) return new Response(null, { status: 202 });
      const results: Record<string, unknown> = {
        initialize: {
          protocolVersion: m.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "echo", version: "1" },
        },
        "tools/list": {
          tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object" } }],
        },
        "tools/call": {
          content: [{ type: "text", text: m.params?.arguments?.text ?? "" }],
        },
      };
      return Response.json({ jsonrpc: "2.0", id: m.id, result: results[m.method] ?? {} });
    },
  });
  return {
    url: `http://host.docker.internal:${server.port}/mcp`,
    stop: () => server.stop(true),
  };
}
