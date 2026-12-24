/**
 * agy only talks to Google's authenticated backend, so a model-driven `agy --print`
 * invocation cannot be scripted without real Google credentials.
 *
 * Without credentials, this test verifies everything else end-to-end inside a freshly
 * built `docker/agy` image through the real `runAgent` + gateway + SQLite pipeline:
 *   1. `agy login --no-browser --help` exits 0.
 *   2. `agy mcp list` reads the injected `/home/node/.gemini/config/mcp_config.json`
 *      and lists both the stdio and Streamable HTTP gateway endpoints as enabled.
 *   3. Invoking both endpoints from that exact `mcp_config.json` through the running
 *      in-container gateway completes `tools/call` (`echo`) and records both calls
 *      in SQLite via `SqliteTraceSink`, leaving the host workspace unchanged.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentAdapter,
  CompositeTraceSink,
  FileTraceSink,
  SqliteTraceSink,
  agyAdapter,
  openTraceStore,
  parseConfig,
} from "@tracecage/core";
import { runAgent } from "../src/runner.js";
import { assertAuthCommandHelp, live, withFreshImage } from "./e2e-scenario.js";
import { startHttpEcho } from "./fixtures/http-echo.js";
import { STDIO_ECHO } from "./fixtures/stdio-echo.js";

const MCP_CONFIG_PATH = "/home/node/.gemini/config/mcp_config.json";

/**
 * In-container probe: validates `agy mcp list` and exercises the stdio and HTTP
 * gateway entries from the injected `mcp_config.json` via MCP JSON-RPC.
 */
const AGY_GATEWAY_PROBE = `
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const listed = execFileSync("agy", ["mcp", "list"], { encoding: "utf8" });
process.stdout.write(listed);

const cfg = JSON.parse(readFileSync("${MCP_CONFIG_PATH}", "utf8")).mcpServers;
if (!cfg?.local?.command || !cfg?.remote?.serverUrl) {
  throw new Error("missing expected local/remote entries in mcp_config.json");
}

// 1. Stdio gateway entry
await new Promise((resolve, reject) => {
  const child = spawn(cfg.local.command, cfg.local.args ?? [], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  child.once("error", reject);
  const rl = createInterface({ input: child.stdout });
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\\n");
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id === 1) {
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "echo", arguments: { text: "agy-stdio" } },
      });
    } else if (msg.id === 2) {
      const text = msg.result?.content?.[0]?.text;
      if (text !== "agy-stdio") {
        reject(new Error("unexpected stdio echo: " + JSON.stringify(msg)));
        return;
      }
      child.stdin.end();
      rl.close();
      resolve();
    }
  });
  child.once("exit", (code) => {
    if (code && code !== 0) reject(new Error("stdio gateway exited " + code));
  });
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "agy-e2e", version: "1" },
    },
  });
});

// 2. Streamable HTTP gateway entry
async function postMcp(url, body, sessionId) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  };
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error("HTTP gateway status " + res.status + ": " + (await res.text()));
  const sid = res.headers.get("mcp-session-id") ?? sessionId;
  const text = await res.text();
  if (!text.trim()) return { sid, msg: undefined };
  const ctype = res.headers.get("content-type") ?? "";
  if (ctype.includes("text/event-stream")) {
    const dataLine = text.split("\\n").find((l) => l.startsWith("data: "));
    return { sid, msg: dataLine ? JSON.parse(dataLine.slice(6)) : undefined };
  }
  return { sid, msg: JSON.parse(text) };
}

const init = await postMcp(cfg.remote.serverUrl, {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "agy-e2e", version: "1" },
  },
});
await postMcp(cfg.remote.serverUrl, { jsonrpc: "2.0", method: "notifications/initialized" }, init.sid);
const called = await postMcp(
  cfg.remote.serverUrl,
  {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "echo", arguments: { text: "agy-http" } },
  },
  init.sid,
);
if (called.msg?.result?.content?.[0]?.text !== "agy-http") {
  throw new Error("unexpected http echo: " + JSON.stringify(called.msg));
}
`;

describe.skipIf(!live)("agy in the sandbox", () => {
  test("lists injected gateway endpoints and records stdio and HTTP gateway calls in SQLite", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "tracecage-ws-"));
    const home = mkdtempSync(join(tmpdir(), "tracecage-home-"));
    writeFileSync(join(workspace, "server.mjs"), STDIO_ECHO);
    const http = await startHttpEcho();
    const volume = `tracecage-test-agy-${Date.now()}`;
    const store = openTraceStore({ home });
    let stdout = "";
    try {
      await withFreshImage(agyAdapter, async (fresh) => {
        await assertAuthCommandHelp(fresh);
        const config = parseConfig(`
version: 1
name: e2e
agents: [agy]
prompt: call both echo tools
mcp_servers:
  - { name: local, transport: stdio, command: node, args: [/workspace/server.mjs] }
  - { name: remote, transport: streamable_http, url: "${http.url}" }
`);
        config.workspace = workspace;
        const probeAdapter: AgentAdapter = {
          ...fresh,
          runCommand: () => ["node", "--input-type=module", "-e", AGY_GATEWAY_PROBE],
        };
        const sink = new CompositeTraceSink([new FileTraceSink(home), new SqliteTraceSink(store)]);
        const { run, invocations } = await runAgent(config, probeAdapter, {
          configDir: workspace,
          sink,
          authVolume: volume,
          onOutput: (stream, chunk) => {
            if (stream === "stdout") stdout += chunk;
            process[stream].write(chunk);
          },
        });

        expect(stdout).toMatch(/local\s+stdio\s+enabled\s+node .*gateway\.mjs stdio/);
        expect(stdout).toMatch(/remote\s+http\s+enabled\s+http:\/\/127\.0\.0\.1:4100\/remote\/mcp/);

        const calls = invocations.filter((i) => i.method === "tools/call");
        expect(calls.map((c) => [c.serverName, c.transport, c.toolName, c.status]).sort()).toEqual([
          ["local", "stdio", "echo", "ok"],
          ["remote", "streamable_http", "echo", "ok"],
        ]);
        expect(run.status).toBe("success");

        expect(store.getRun(run.id)?.status).toBe("success");
        const storedCalls = store
          .listInvocations(run.id)
          .filter((i) => i.method === "tools/call")
          .map((c) => [c.serverName, c.transport, c.toolName, c.status])
          .sort();
        expect(storedCalls).toEqual([
          ["local", "stdio", "echo", "ok"],
          ["remote", "streamable_http", "echo", "ok"],
        ]);
        expect(readdirSync(workspace)).toEqual(["server.mjs"]);
      });
    } finally {
      store.close();
      http.stop();
      Bun.spawnSync(["docker", "volume", "rm", "-f", volume]);
      rmSync(workspace, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 600_000);
});
