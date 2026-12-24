/**
 * Reference MCP server over Streamable HTTP (`ref-http`), stateless mode.
 * Run: `bun fixtures/mcp/http-server.ts --port 0`
 * Prints the listening URL to stderr once ready. Binds to loopback; pass `--host 0.0.0.0` on a
 * Linux Docker engine so the sandbox can reach it (this also exposes it to your network).
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { TOOLS, handleToolCall } from "./tools.ts";

const portFlag = process.argv.indexOf("--port");
const port = portFlag >= 0 ? Number(process.argv[portFlag + 1]) : 0;

// Stateless mode: every request gets a fresh server + transport pair, as the
// SDK forbids reusing a session-less transport across requests.
async function serve(request: Request): Promise<Response> {
  const server = new Server(
    { name: "tracecage-ref-http", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) =>
    handleToolCall(req.params.name, req.params.arguments as Record<string, unknown>),
  );
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}

const hostFlag = process.argv.indexOf("--host");
const hostname = hostFlag >= 0 ? String(process.argv[hostFlag + 1]) : "127.0.0.1";
const http = Bun.serve({ port, hostname, fetch: serve });
console.error(`tracecage ref-http server ready on http://${hostname}:${http.port}/mcp`);
