/**
 * End-to-end QA: reference MCP fixtures -> gateway -> SqliteTraceSink -> SQLite,
 * plus runner bookkeeping (no_mcp_called / container errors) with an injected
 * docker, host-workspace immutability, and adapter config generation.
 * No Docker required except the single `live`-gated ephemeral-workspace test.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  type Docker,
  type McpInvocation,
  type RunRecord,
  SqliteTraceSink,
  type StoredInvocation,
  type TraceStore,
  claudeAdapter,
  codexAdapter,
  loadConfig,
  openTraceStore,
  runSandbox,
} from "@tracecage/core";
import { buildGatewayBundle, planGateway, serveHttp } from "@tracecage/gateway";
import { runAgent } from "../../src/runner.js";
import { live } from "../e2e-scenario.js";

const ROOT = resolve(import.meta.dir, "../../../..");
const STDIO_FIXTURE = join(ROOT, "fixtures/mcp/stdio-server.ts");
const HTTP_FIXTURE = join(ROOT, "fixtures/mcp/http-server.ts");
const WORKSPACE_FIXTURE = join(ROOT, "fixtures/workspace");
const DIFF_MARKER = "---tracecage-patch---\n";

const temps: string[] = [];
const stores: TraceStore[] = [];
const procs: { kill: () => void }[] = [];

function tempdir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function tempStore(): TraceStore {
  const store = openTraceStore({ home: tempdir("tracecage-qa-home-") });
  stores.push(store);
  return store;
}

function runRecord(id: string, status: RunRecord["status"] = "running"): RunRecord {
  return {
    id,
    agent: "claude",
    scenarioName: "qa",
    prompt: "qa",
    status,
    startedAt: new Date().toISOString(),
    workspaceSrc: "/tmp/ws",
    exitCode: status === "running" ? undefined : 0,
    finishedAt: status === "running" ? undefined : new Date().toISOString(),
  };
}

const CALL_TIMEOUT = 20_000;

/** Calls a tool with a hard timeout so a stalled upstream fails fast instead of hanging. */
function callTool(client: Client, name: string, args?: Record<string, unknown>) {
  return Promise.race([
    client.callTool({ name, arguments: args }),
    Bun.sleep(CALL_TIMEOUT).then(() => {
      throw new Error(`callTool ${name} timed out`);
    }),
  ]);
}

/** echo ok, fail_tool -> tool error, slow_tool within latency bounds, unknown tool -> json_rpc. */
async function exerciseFixtures(client: Client) {
  const echo = await callTool(client, "echo", { text: "hello qa" });
  expect(echo.content).toEqual([{ type: "text", text: "hello qa" }]);

  const fail = await callTool(client, "fail_tool", { reason: "qa" });
  expect(fail.isError).toBe(true);

  await callTool(client, "slow_tool", { ms: 500 });
  await expect(callTool(client, "does_not_exist")).rejects.toThrow();
}

function byTool(calls: StoredInvocation[], tool: string): StoredInvocation {
  const call = calls.find((c) => c.toolName === tool && c.method === "tools/call");
  expect(call, `expected a tools/call for ${tool}`).toBeDefined();
  return call as StoredInvocation;
}

function expectToolRows(store: TraceStore, runId: string) {
  const calls = store.listInvocations(runId).filter((c) => c.method === "tools/call");
  expect(byTool(calls, "echo").status).toBe("ok");
  expect(byTool(calls, "fail_tool").errorClass).toBe("tool");
  const slow = byTool(calls, "slow_tool");
  expect(slow.status).toBe("ok");
  expect(slow.latencyMs).toBeGreaterThanOrEqual(490);
  expect(slow.latencyMs).toBeLessThan(30_000);
  expect(byTool(calls, "does_not_exist").errorClass).toBe("json_rpc");
}

afterAll(() => {
  for (const proc of procs) proc.kill();
  for (const store of stores) store.close();
  for (const dir of temps) {
    for (let i = 0; i < 10; i++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        Bun.sleepSync(50);
      }
    }
  }
});

describe("gateway + fixtures -> SQLite (stdio)", () => {
  test("proxies the reference stdio server and persists classified calls", async () => {
    const bundle = await buildGatewayBundle();
    const dir = tempdir("tracecage-qa-gw-");
    const eventsPath = join(dir, "events.jsonl");
    const server = {
      name: "ref-stdio",
      transport: "stdio",
      command: "bun",
      args: [STDIO_FIXTURE],
    };
    const gw = join(dir, "gw.json");
    writeFileSync(gw, JSON.stringify({ eventsPath, port: 0, servers: [server], redaction: {} }));

    // The bun-spawned fixture can lose the occasional startup race; retry the
    // whole wrapper session rather than tolerating flakes.
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const client = new Client({ name: "qa", version: "1" });
        await client.connect(
          new StdioClientTransport({
            command: "node",
            args: [bundle, "stdio", gw, "ref-stdio"],
          }),
        );
        await exerciseFixtures(client);
        await client.close();
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        await Bun.sleep(500);
      }
    }
    if (lastError) throw lastError;

    const recorded = readFileSync(eventsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as McpInvocation);
    const store = tempStore();
    const sink = new SqliteTraceSink(store);
    sink.saveRun(runRecord("qa-stdio"));
    for (const invocation of recorded) sink.saveInvocation("qa-stdio", invocation);
    sink.saveRun({ ...runRecord("qa-stdio", "success") });

    expectToolRows(store, "qa-stdio");
    expect(store.getRun("qa-stdio")?.status).toBe("success");
    expect(store.getRunSummary("qa-stdio").protocolRequestCount).toBe(recorded.length);
  }, 60_000);

  test("classifies an unstartable stdio server as a transport error", async () => {
    const bundle = await buildGatewayBundle();
    const dir = tempdir("tracecage-qa-gw-dead-");
    const eventsPath = join(dir, "events.jsonl");
    const server = {
      name: "ref-dead",
      transport: "stdio",
      command: "bun",
      args: ["-e", "process.exit(1)"],
    };
    writeFileSync(
      join(dir, "gw.json"),
      JSON.stringify({ eventsPath, port: 0, servers: [server], redaction: {} }),
    );
    const client = new Client({ name: "qa", version: "1" });
    await expect(
      client.connect(
        new StdioClientTransport({
          command: "node",
          args: [bundle, "stdio", join(dir, "gw.json"), "ref-dead"],
        }),
      ),
    ).rejects.toThrow();
    // The initialize request is pending when the upstream dies, so it is
    // recorded with the transport error class.
    const recorded = existsSync(eventsPath)
      ? readFileSync(eventsPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as McpInvocation)
      : [];
    expect(recorded.some((i) => i.errorClass === "transport")).toBe(true);
  }, 60_000);
});

describe("gateway + fixtures -> SQLite (streamable_http)", () => {
  test("proxies the reference HTTP server and persists classified calls", async () => {
    const proc = Bun.spawn(["bun", HTTP_FIXTURE, "--port", "0"], {
      stderr: "pipe",
      stdout: "ignore",
    });
    procs.push(proc);
    let stderr = "";
    const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
    let upstreamUrl: string | undefined;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      stderr += new TextDecoder().decode(value);
      const match = /ready on (http:\/\/\S+)/.exec(stderr);
      if (done || match) {
        upstreamUrl = match?.[1];
        break;
      }
    }
    expect(upstreamUrl, "fixture HTTP server did not print its ready line").toBeDefined();

    const recorded: McpInvocation[] = [];
    const proxy = await serveHttp(
      {
        eventsPath: "",
        port: 0,
        servers: [{ name: "ref-http", transport: "streamable_http", url: upstreamUrl as string }],
        redaction: {},
      },
      (event) => recorded.push(event),
    );
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    try {
      const client = new Client({ name: "qa", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${proxyUrl}/ref-http/mcp`)));
      await exerciseFixtures(client);
      await client.close();

      const store = tempStore();
      const sink = new SqliteTraceSink(store);
      sink.saveRun(runRecord("qa-http"));
      for (const invocation of recorded) sink.saveInvocation("qa-http", invocation);
      sink.saveRun({ ...runRecord("qa-http", "success") });
      expectToolRows(store, "qa-http");

      // Killing the fixture makes the next connect a transport error.
      proc.kill();
      await expect(proc.exited).resolves.toBeNumber();
      const late = new Client({ name: "qa", version: "1" });
      await expect(
        late.connect(new StreamableHTTPClientTransport(new URL(`${proxyUrl}/ref-http/mcp`))),
      ).rejects.toThrow();
      expect(recorded.some((i) => i.errorClass === "transport")).toBe(true);
    } finally {
      proxy.closeAllConnections();
      proxy.close();
    }
  }, 60_000);
});

describe("runAgent with an injected docker", () => {
  function fakeDocker(agentExit: number): { docker: Docker; calls: string[] } {
    const calls: string[] = [];
    const docker: Docker = async (args, options) => {
      calls.push(args.join(" "));
      if (args[0] === "start" && args[1] === "-a" && args[2]?.startsWith("tracecage-run-")) {
        options?.onOutput?.("stdout", "fake agent output\n");
        options?.onOutput?.("stderr", "fake agent warning\n");
        return {
          exitCode: agentExit,
          stdout: "fake agent output\n",
          stderr: "fake agent warning\n",
        };
      }
      if (args[0] === "run" && args[1] === "--name" && args[2]?.startsWith("tracecage-diff-")) {
        const patch = [
          "diff --git a/f.txt b/f.txt",
          "new file mode 100644",
          "--- /dev/null",
          "+++ b/f.txt",
          "@@ -0,0 +1 @@",
          "+hi",
          "",
        ].join("\n");
        return { exitCode: 0, stdout: `\n${DIFF_MARKER}${patch}`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    return { docker, calls };
  }

  function scenario() {
    const workspace = tempdir("tracecage-qa-ws-");
    return loadConfigString(workspace);
  }

  function loadConfigString(workspace: string) {
    const path = join(workspace, "tracecage.yaml");
    writeFileSync(
      path,
      `version: 1
name: qa
agents: [claude]
workspace: ${workspace.replaceAll("\\", "/")}
prompt: do nothing
mcp_servers:
  - { name: ref-stdio, transport: stdio, command: bun, args: ["ignored.ts"] }
`,
    );
    return { config: loadConfig(path), configDir: workspace };
  }

  test("stores no_mcp_called when the run produced no tool calls", async () => {
    const { config, configDir } = scenario();
    const { docker } = fakeDocker(0);
    const store = tempStore();
    const { run } = await runAgent(config, claudeAdapter, {
      configDir,
      docker,
      sink: new SqliteTraceSink(store),
    });
    expect(run.status).toBe("no_mcp_called");
    const stored = store.getRun(run.id);
    expect(stored?.status).toBe("no_mcp_called");
    // Container output was forwarded to the sink as run events.
    const types = store.listEvents(run.id).map((e) => e.type);
    expect(types).toContain("stdout");
    expect(types).toContain("stderr");
    // The diff sink path persisted the fake differ output.
    expect(store.getDiff(run.id)?.filesAdded).toBe(1);
  }, 60_000);

  test("stores error/container when the agent exits non-zero", async () => {
    const { config, configDir } = scenario();
    const { docker } = fakeDocker(42);
    const store = tempStore();
    const { run } = await runAgent(config, claudeAdapter, {
      configDir,
      docker,
      sink: new SqliteTraceSink(store),
    });
    expect(run.status).toBe("error");
    const stored = store.getRun(run.id);
    expect(stored?.status).toBe("error");
    expect(stored?.errorClass).toBe("container");
    expect(stored?.exitCode).toBe(42);
  }, 60_000);
});

describe("ephemeral workspace (Docker)", () => {
  function hashTree(root: string): Map<string, string> {
    const map = new Map<string, string>();
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else map.set(relative(root, full), Bun.hash.xxHash64(readFileSync(full)).toString());
      }
    };
    walk(root);
    return map;
  }

  test.skipIf(!live)(
    "keeps the host tree byte-for-byte unchanged and records the diff",
    async () => {
      const workspace = tempdir("tracecage-qa-live-ws-");
      cpSync(WORKSPACE_FIXTURE, workspace, { recursive: true });
      const before = hashTree(workspace);
      const store = tempStore();
      const sink = new SqliteTraceSink(store);
      const runId = `qa-live-${Date.now()}`;
      sink.saveRun(runRecord(runId));

      const result = await runSandbox(
        {
          runId,
          image: "tracecage/base",
          workspace,
          timeoutSeconds: 60,
          command: [
            "sh",
            "-c",
            "echo change >> src/hello.txt; rm src/notes.txt; echo new > added.txt",
          ],
        },
        undefined,
      );

      expect(result.diff.filesAdded).toBe(1);
      expect(result.diff.filesModified).toBe(1);
      expect(result.diff.filesDeleted).toBe(1);
      expect(hashTree(workspace)).toEqual(before);

      sink.saveDiff(runId, result.diff);
      sink.saveRun({ ...runRecord(runId, "success"), exitCode: result.exitCode });
      const diff = store.getDiff(runId);
      expect(diff?.filesAdded).toBe(1);
      expect(diff?.filesModified).toBe(1);
      expect(diff?.filesDeleted).toBe(1);
      expect(diff?.files.map((f) => f.status).sort()).toEqual(["added", "deleted", "modified"]);
    },
    300_000,
  );
});

describe("adapter config generation", () => {
  test("claude emits JSON, codex emits TOML, both listing ref-stdio and ref-http", () => {
    const config = loadConfig(join(ROOT, "fixtures/tracecage.yaml"));
    const plan = planGateway(config.mcp_servers, config.redaction);
    const ctx = { config, gatewayEndpoints: plan.endpoints, workspaceDir: "/workspace" };

    const claudeFiles = claudeAdapter.configFiles(ctx);
    const claudeJson = JSON.parse(claudeFiles[0]?.content ?? "{}") as {
      mcpServers?: Record<string, unknown>;
    };
    expect(Object.keys(claudeJson.mcpServers ?? {}).sort()).toEqual(["ref-http", "ref-stdio"]);

    const codexFiles = codexAdapter.configFiles(ctx);
    const codexToml = Bun.TOML.parse(codexFiles[0]?.content ?? "") as {
      mcp_servers?: Record<string, { command?: string; url?: string }>;
    };
    expect(codexToml.mcp_servers?.["ref-stdio"]?.command).toBe("node");
    expect(codexToml.mcp_servers?.["ref-http"]?.url).toContain("ref-http/mcp");
  });
});
