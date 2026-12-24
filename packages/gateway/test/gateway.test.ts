import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { type McpInvocation, type McpServerConfig, REDACTED, redact } from "@tracecage/core";
import { type GatewayConfig, buildGatewayBundle, planGateway, serveHttp } from "../src/index.js";
import { echoServer } from "./fixtures/echo-server.js";

const FIXTURE = join(import.meta.dir, "fixtures", "echo-server.ts");
const listen = (server: Server) =>
  new Promise<string>((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    );
  });
const read = (path: string): McpInvocation[] =>
  readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

async function exercise(client: Client) {
  await client.listTools();
  const ok = await client.callTool({ name: "echo", arguments: { text: "hello" } });
  expect(ok.content).toEqual([{ type: "text", text: "hello" }]);
  expect((await client.callTool({ name: "fail", arguments: {} })).isError).toBe(true);
}

describe("redact", () => {
  test("masks sensitive keys, token shapes and configured secrets", () => {
    const input = {
      Authorization: "x",
      nested: [{ api_key: "y", note: "Bearer abcdefghijklmnop and hunter2hunter2" }],
      max_tokens: 5,
    };
    expect(redact(input, { secrets: ["hunter2hunter2"] })).toEqual({
      Authorization: REDACTED,
      nested: [{ api_key: REDACTED, note: `${REDACTED} and ${REDACTED}` }],
      max_tokens: 5,
    });
  });

  test("truncates oversized payloads", () => {
    expect(redact({ a: "z".repeat(100) }, { maxBytes: 20 })).toMatchObject({ truncated: true });
  });
});

describe("stdio wrapper (bundled, run with node)", () => {
  let bundle: string;
  beforeAll(async () => {
    bundle = await buildGatewayBundle();
  });

  async function connect(server: McpServerConfig) {
    const dir = mkdtempSync(join(tmpdir(), "tracecage-gw-"));
    const events = join(dir, "events.jsonl");
    const config: GatewayConfig = {
      eventsPath: events,
      port: 0,
      servers: [server],
      redaction: {},
    };
    writeFileSync(join(dir, "gw.json"), JSON.stringify(config));
    const client = new Client({ name: "t", version: "1" });
    const transport = new StdioClientTransport({
      command: "node",
      args: [bundle, "stdio", join(dir, "gw.json"), server.name],
    });
    await client.connect(transport);
    return { client, events };
  }

  test("proxies frames cleanly and records ok and tool errors", async () => {
    const { client, events } = await connect({
      name: "echo",
      transport: "stdio",
      command: "bun",
      args: [FIXTURE],
    });
    await exercise(client);
    await client.close();
    const recorded = read(events);
    expect(recorded.map((e) => e.method)).toEqual([
      "initialize",
      "tools/list",
      "tools/call",
      "tools/call",
    ]);
    const calls = recorded.filter((e) => e.method === "tools/call");
    expect(calls.map((c) => [c.toolName, c.status, c.errorClass])).toEqual([
      ["echo", "ok", null],
      ["fail", "error", "tool"],
    ]);
    expect(calls[0]?.args).toEqual({ text: "hello" });
    expect(calls[0]?.latencyMs).toBeGreaterThan(0);
  }, 30_000);

  test("classifies an unstartable server as a transport error", async () => {
    await expect(
      connect({ name: "nope", transport: "stdio", command: "tracecage-missing", args: [] }),
    ).rejects.toThrow("unreachable");
  }, 30_000);
});

describe("HTTP proxy", () => {
  const events: McpInvocation[] = [];
  const seenAuth: string[] = [];
  const sse = new Map<string, SSEServerTransport>();
  let upstream: Server;
  let proxy: Server;
  let proxyUrl: string;

  beforeAll(async () => {
    upstream = createServer(async (request, response) => {
      seenAuth.push(String(request.headers.authorization));
      const url = new URL(request.url ?? "/", "http://x");
      if (url.pathname === "/mcp") {
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        await echoServer().connect(transport);
        await transport.handleRequest(request, response);
      } else if (url.pathname === "/sse") {
        const transport = new SSEServerTransport("/messages", response);
        sse.set(transport.sessionId, transport);
        await echoServer().connect(transport);
      } else if (url.pathname === "/messages") {
        await sse
          .get(url.searchParams.get("sessionId") ?? "")
          ?.handlePostMessage(request, response);
      } else {
        response.writeHead(502).end();
      }
    });
    const base = await listen(upstream);
    const headers = { Authorization: "Bearer super-secret-value" };
    proxy = await serveHttp(
      {
        eventsPath: "",
        port: 0,
        redaction: {},
        servers: [
          { name: "modern", transport: "streamable_http", url: `${base}/mcp`, headers },
          { name: "legacy", transport: "sse", url: `${base}/sse` },
          { name: "down", transport: "streamable_http", url: `${base}/broken` },
        ],
      },
      (e) => events.push(e),
    );
    proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    for (const server of [proxy, upstream]) {
      server.closeAllConnections();
      server.close();
    }
  });

  const connect = async (name: string) => {
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${proxyUrl}/${name}/mcp`)));
    return client;
  };

  for (const name of ["modern", "legacy"]) {
    test(`forwards to the ${name} upstream and records calls`, async () => {
      const client = await connect(name);
      await exercise(client);
      await client.close();
      const calls = events.filter((e) => e.serverName === name && e.method === "tools/call");
      expect(calls.map((c) => c.errorClass)).toEqual([null, "tool"]);
    });
  }

  test("sends configured headers upstream without storing them", () => {
    expect(seenAuth).toContain("Bearer super-secret-value");
    expect(JSON.stringify(events)).not.toContain("super-secret-value");
  });

  test("records an unreachable upstream as transport error", async () => {
    await expect(connect("down")).rejects.toThrow();
    expect(events.find((e) => e.serverName === "down")?.errorClass).toBe("transport");
  });
});

describe("planGateway", () => {
  test("never exposes the real server command or headers to the agent config", () => {
    const plan = planGateway([
      { name: "a", transport: "sse", url: "https://example.com/sse", headers: { k: "v" } },
      { name: "b", transport: "stdio", command: "real", args: [] },
    ]);
    expect(JSON.stringify(plan.endpoints)).not.toContain("example.com");
    expect(plan.endpoints.map((e) => e.transport)).toEqual(["streamable_http", "stdio"]);
    expect(JSON.stringify(plan.endpoints)).not.toContain("real");
  });
});
