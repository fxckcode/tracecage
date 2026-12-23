/**
 * Runs the real Claude Code CLI in the sandbox against a scripted model API on the host,
 * so the MCP path is exercised end to end without credentials.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileTraceSink, claudeAdapter, parseConfig } from "@tracecage/core";
import { runAgent } from "../src/runner.js";
import { anthropicModel } from "./fixtures/fake-model.js";
import { startHttpEcho } from "./fixtures/http-echo.js";
import { STDIO_ECHO } from "./fixtures/stdio-echo.js";

const live = process.env.TRACECAGE_DOCKER_TESTS === "1";

describe.skipIf(!live)("claude end to end", () => {
  test("routes stdio and HTTP MCP calls through the gateway", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "tracecage-ws-"));
    writeFileSync(join(workspace, "server.mjs"), STDIO_ECHO);
    const http = await startHttpEcho();
    const model = anthropicModel(["mcp__local__echo", "mcp__remote__echo"]);
    const volume = `tracecage-test-claude-${Date.now()}`;
    try {
      const config = parseConfig(`
version: 1
name: e2e
agents: [claude]
prompt: call both echo tools
mcp_servers:
  - { name: local, transport: stdio, command: node, args: [/workspace/server.mjs] }
  - { name: remote, transport: streamable_http, url: "${http.url}" }
`);
      config.workspace = workspace;
      const { run, invocations } = await runAgent(config, claudeAdapter, {
        configDir: workspace,
        sink: new FileTraceSink(mkdtempSync(join(tmpdir(), "tracecage-home-"))),
        authVolume: volume,
        env: {
          ANTHROPIC_BASE_URL: model.url,
          ANTHROPIC_API_KEY: "test-key",
          ENABLE_TOOL_SEARCH: "false",
        },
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
      model.stop();
      http.stop();
      Bun.spawnSync(["docker", "volume", "rm", "-f", volume]);
    }
  }, 600_000);
});
