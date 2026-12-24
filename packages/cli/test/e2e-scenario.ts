/**
 * Shared end-to-end scenario: a real agent CLI in the sandbox, driven by a scripted model API
 * on the host, calls one stdio and one Streamable HTTP MCP tool through the gateway.
 */
import { expect } from "bun:test";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentAdapter, FileTraceSink, parseConfig } from "@tracecage/core";
import { runAgent } from "../src/runner.js";
import { startHttpEcho } from "./fixtures/http-echo.js";
import { STDIO_ECHO } from "./fixtures/stdio-echo.js";

export const live = process.env.TRACECAGE_DOCKER_TESTS === "1";

export async function echoScenario(adapter: AgentAdapter, env: Record<string, string> = {}) {
  const workspace = mkdtempSync(join(tmpdir(), "tracecage-ws-"));
  writeFileSync(join(workspace, "server.mjs"), STDIO_ECHO);
  const http = await startHttpEcho();
  const volume = `tracecage-test-${adapter.id}-${Date.now()}`;
  try {
    const config = parseConfig(`
version: 1
name: e2e
agents: [${adapter.id}]
prompt: call both echo tools
mcp_servers:
  - { name: local, transport: stdio, command: node, args: [/workspace/server.mjs] }
  - { name: remote, transport: streamable_http, url: "${http.url}" }
`);
    config.workspace = workspace;
    const { run, invocations } = await runAgent(config, adapter, {
      configDir: workspace,
      sink: new FileTraceSink(mkdtempSync(join(tmpdir(), "tracecage-home-"))),
      authVolume: volume,
      env,
      onOutput: (stream, chunk) => process[stream].write(chunk),
    });
    const calls = invocations.filter((i) => i.method === "tools/call");
    expect(calls.map((c) => [c.serverName, c.status]).sort()).toEqual([
      ["local", "ok"],
      ["remote", "ok"],
    ]);
    expect(run.status).toBe("success");
    expect(readdirSync(workspace)).toEqual(["server.mjs"]);
  } finally {
    http.stop();
    Bun.spawnSync(["docker", "volume", "rm", "-f", volume]);
  }
}
