import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

export function echoServer(): McpServer {
  const server = new McpServer({ name: "echo", version: "1.0.0" });
  server.tool("echo", { text: z.string() }, async ({ text }) => ({
    content: [{ type: "text", text }],
  }));
  server.tool("fail", {}, async () => ({
    isError: true,
    content: [{ type: "text", text: "boom" }],
  }));
  return server;
}

if (import.meta.main) await echoServer().connect(new StdioServerTransport());
