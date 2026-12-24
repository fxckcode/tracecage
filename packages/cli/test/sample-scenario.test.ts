import { describe, expect, test } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { type McpInvocation, claudeAdapter, createArgs, loadConfig } from "@tracecage/core";
import { TOOLS } from "../../../fixtures/mcp/tools.js";
import { runAgent } from "../src/runner.js";
import { live } from "./e2e-scenario.js";

const root = resolve(import.meta.dir, "../../..");
const scenario = join(root, "fixtures/tracecage.yaml");
const sandboxSpec = {
  runId: "r",
  image: "i",
  workspace: ".",
  command: ["true"],
  timeoutSeconds: 1,
};

describe("sample scenario", () => {
  test("lists both claude and codex so the README comparison command works", () => {
    expect(loadConfig(scenario).agents).toEqual(["claude", "codex"]);
  });

  test("adds the host alias only when asked", () => {
    const alias = "host.docker.internal:host-gateway";
    expect(createArgs(sandboxSpec, "n", "vol")).not.toContain(alias);
    expect(createArgs({ ...sandboxSpec, hostAccess: true }, "n", "vol")).toContain(alias);
  });

  test("the workspace stdio server matches the reference tools", async () => {
    const server = Bun.spawn(["node", "fixtures/workspace/mcp/stdio-server.mjs"], {
      cwd: root,
      stdin: "pipe",
      stdout: "pipe",
    });
    const requests = [
      { id: 1, method: "tools/list" },
      { id: 2, method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } },
      { id: 3, method: "tools/call", params: { name: "fail_tool", arguments: { reason: "x" } } },
      { id: 4, method: "tools/call", params: { name: "nope", arguments: {} } },
    ];
    for (const request of requests) {
      server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`);
    }
    server.stdin.end();
    const replies = (await new Response(server.stdout).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .sort((x, y) => x.id - y.id);
    expect(replies[0].result.tools).toEqual(TOOLS);
    expect(replies[1].result.content).toEqual([{ type: "text", text: "hi" }]);
    expect(replies[2].result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "fail_tool: x" }],
    });
    expect(replies[3].error.message).toBe("unknown tool: nope");
  }, 30_000);

  test.skipIf(!live)(
    "both servers answer from inside the sandbox",
    async () => {
      const host = process.platform === "linux" ? "0.0.0.0" : "127.0.0.1";
      const args = ["fixtures/mcp/http-server.ts", "--port", "8787", "--host", host];
      const http = Bun.spawn(["bun", ...args], {
        cwd: root,
        stderr: "pipe",
      });
      // Docker Desktop reaches the host's loopback; a Linux bridge needs a wider bind.
      const volume = `tracecage-test-auth-${Date.now()}`;
      try {
        const rpc = (id: number, method: string, params: unknown) =>
          JSON.stringify({ jsonrpc: "2.0", id, method, params });
        const init = rpc(1, "initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "c", version: "1" },
        });
        const call = rpc(2, "tools/call", { name: "echo", arguments: { text: "hi" } });
        const post = (body: string, extra = "") =>
          `curl -s -m 8 -D /tmp/headers ${extra} -X POST http://127.0.0.1:4100/ref-http/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '${body}'`;
        // The proxy keeps a session, so the call repeats the id it was given.
        const session = `-H "$(grep -i '^mcp-session-id:' /tmp/headers | tr -d '\\r')"`;
        const script = `(echo '${init}'; sleep 2; echo '${call}'; sleep 2) | node /tracecage/bin/gateway.mjs stdio /tracecage/gateway.json ref-stdio; ${post(init)}; ${post(call, session)}`;
        const stored: McpInvocation[] = [];
        let output = "";
        await runAgent(
          loadConfig(scenario),
          { ...claudeAdapter, runCommand: () => ["sh", "-c", script] },
          {
            configDir: dirname(scenario),
            authVolume: volume,
            onOutput: (_, chunk) => {
              output += chunk;
            },
            sink: {
              saveRun: () => {},
              saveDiff: () => {},
              saveInvocation: (_, invocation) => stored.push(invocation),
            },
          },
        );
        const calls = stored.filter((i) => i.method === "tools/call");
        if (calls.length < 2) console.log(output);
        expect(calls.map((i) => `${i.serverName} ${i.status}`).sort()).toEqual([
          "ref-http ok",
          "ref-stdio ok",
        ]);
        expect(output).toContain("hi");
      } finally {
        http.kill();
        Bun.spawnSync(["docker", "volume", "rm", "-f", volume]);
      }
    },
    300_000,
  );
});
