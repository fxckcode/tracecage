import { randomUUID } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { bridge } from "./bridge.js";
import { type GatewayConfig, recorderFor, upstreamFor } from "./config.js";
import type { Emit } from "./recorder.js";

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
}

function reply(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }));
}

/**
 * Streamable HTTP endpoint at `/<server>/mcp` for every HTTP or legacy SSE server.
 * Binds to loopback: only processes inside the same sandbox can reach it.
 */
export async function serveHttp(config: GatewayConfig, emit: Emit): Promise<Server> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const name = /^\/([^/]+)\/mcp$/.exec((request.url ?? "").split("?")[0] ?? "")?.[1];
    const server = config.servers.find((s) => s.name === name && s.transport !== "stdio");
    if (!server) return reply(response, 404, "unknown MCP server");

    const body = request.method === "POST" ? await readBody(request) : undefined;
    const sessionId = request.headers["mcp-session-id"];
    let transport =
      typeof sessionId === "string" ? sessions.get(`${name}:${sessionId}`) : undefined;

    if (!transport) {
      if (sessionId) return reply(response, 404, "unknown session");
      if (!isInitializeRequest(body)) return reply(response, 400, "expected initialize");
      const created = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(`${name}:${id}`, created);
        },
        onsessionclosed: (id) => {
          sessions.delete(`${name}:${id}`);
        },
      });
      await bridge(created, upstreamFor(server), recorderFor(config, server, emit));
      transport = created;
    }
    await transport.handleRequest(request, response, body);
  };

  const http = createServer((request, response) => {
    handle(request, response).catch((error: Error) => {
      process.stderr.write(`[tracecage-gateway] ${error.message}\n`);
      if (!response.headersSent) reply(response, 500, "gateway error");
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(config.port, "127.0.0.1", resolve);
  });
  return http;
}
