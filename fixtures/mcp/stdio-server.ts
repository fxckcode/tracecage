/**
 * Reference MCP server over stdio (`ref-stdio`). Run: `bun fixtures/mcp/stdio-server.ts`
 * Protocol goes over stdout; logs go to stderr so the stream stays clean.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { TOOLS, handleToolCall } from "./tools.ts";

const server = new Server(
  { name: "tracecage-ref-stdio", version: "1.0.0" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
server.setRequestHandler(CallToolRequestSchema, async (request) =>
  handleToolCall(request.params.name, request.params.arguments as Record<string, unknown>),
);

await server.connect(new StdioServerTransport());
console.error("tracecage ref-stdio server ready");
