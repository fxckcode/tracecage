import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Docker,
  type DockerOptions,
  type McpInvocation,
  type RunRecord,
  SqliteTraceSink,
  type TraceStore,
  loadConfig,
  openTraceStore,
} from "@tracecage/core";
import { memberMetrics, printComparison, runBatch } from "../src/batch.js";

const DIFF_MARKER = "---tracecage-patch---\n";
const temps: string[] = [];
const stores: TraceStore[] = [];

function tempdir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function tempStore(): TraceStore {
  const store = openTraceStore({ home: tempdir("tracecage-batch-home-") });
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of temps.splice(0)) {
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

interface Captured {
  calls: string[];
  /** Contents of each staged inject dir at `docker cp` time (container paths). */
  staged: string[][];
  /** `docker cp` destinations (volume targets). */
  cpTargets: string[];
}

function fakeDocker(opts: { failImage?: string; agentExit?: number } = {}): {
  docker: Docker;
  captured: Captured;
} {
  const captured: Captured = { calls: [], staged: [], cpTargets: [] };
  const docker: Docker = async (args: string[], options?: DockerOptions) => {
    captured.calls.push(args.join(" "));
    if (args[0] === "image" && args[1] === "inspect" && args[2] === opts.failImage) {
      return { exitCode: 1, stdout: "", stderr: "no such image" };
    }
    if (args[0] === "build" && args[2] === opts.failImage) {
      return { exitCode: 1, stdout: "", stderr: "build failed" };
    }
    if (args[0] === "start" && args[1] === "-a" && args[2]?.startsWith("tracecage-run-")) {
      options?.onOutput?.("stdout", "agent out\n");
      return { exitCode: opts.agentExit ?? 0, stdout: "agent out\n", stderr: "" };
    }
    if (args[0] === "cp") {
      const src = args[1] as string;
      captured.cpTargets.push(args[2] as string);
      if (src.includes("tracecage-inject-")) {
        const root = src.endsWith("/.") ? src.slice(0, -2) : src;
        const list: string[] = [];
        const walk = (d: string) => {
          for (const e of readdirSync(d)) {
            const full = join(d, e);
            try {
              readdirSync(full);
              walk(full);
            } catch {
              list.push(full.slice(root.length).replaceAll("\\", "/"));
            }
          }
        };
        walk(src);
        captured.staged.push(list);
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "run" && args[2]?.startsWith("tracecage-diff-")) {
      return {
        exitCode: 0,
        stdout: `A\tf.txt\n${DIFF_MARKER}diff --git a/f.txt b/f.txt\nnew file mode 100644\n`,
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { docker, captured };
}

function scenario(extra = "") {
  const workspace = tempdir("tracecage-batch-ws-");
  mkdirSync(join(workspace, "skill-a"), { recursive: true });
  writeFileSync(join(workspace, "skill-a", "SKILL.md"), "# skill\n");
  mkdirSync(join(workspace, "plug-a"), { recursive: true });
  writeFileSync(join(workspace, "plug-a", "manifest.json"), "{}\n");
  const path = join(workspace, "tracecage.yaml");
  writeFileSync(
    path,
    `version: 1
name: batch-qa
agents: [claude, codex]
workspace: ${workspace.replaceAll("\\", "/")}
prompt: compare me
mcp_servers:
  - { name: ref-stdio, transport: stdio, command: bun, args: ["ignored.ts"] }
skills:
  - { name: skill-a, path: ./skill-a }
plugins:
  - { name: plug-a, path: ./plug-a }
${extra}`,
  );
  return { config: loadConfig(path), configDir: workspace };
}

describe("runBatch", () => {
  test("two agents share one batchId and each gets its own workspace copy", async () => {
    const { config, configDir } = scenario();
    const { docker, captured } = fakeDocker();
    const store = tempStore();
    const result = await runBatch(config, ["claude", "codex"], {
      configDir,
      docker,
      sink: new SqliteTraceSink(store),
    });

    expect(result.members.map((m) => m.agent)).toEqual(["claude", "codex"]);
    expect(result.members.every((m) => m.run.batchId === result.batchId)).toBe(true);

    const runs = store.getBatch(result.batchId);
    expect(runs).toHaveLength(2);
    expect(new Set(runs.map((r) => r.batchId)).size).toBe(1);
    expect(runs.map((r) => r.status)).toEqual(["no_mcp_called", "no_mcp_called"]);

    // Each run copied the workspace into its own seed/work volumes.
    const seeds = captured.calls.filter((c) => c.startsWith("cp ") && c.includes("/tc/work"));
    expect(seeds).toHaveLength(2);
    expect(new Set(seeds.map((c) => /tracecage-seed-[^:]+/.exec(c)?.[0])).size).toBe(2);

    // The bundle was mapped onto each adapter's own mount paths.
    const staged = captured.staged.flat().join("\n");
    expect(staged).toContain(".claude/skills/skill-a");
    expect(staged).toContain("agent/plugins/plug-a"); // claude plugins live under /tracecage/agent
    expect(staged).toContain(".agents/skills/skill-a");
    expect(staged).toContain(".agents/plugins/plug-a");
  }, 60_000);

  test("a failing agent is recorded as error/container and the batch continues", async () => {
    const { config, configDir } = scenario();
    const { docker } = fakeDocker({ failImage: "tracecage/codex:0.180.0" });
    const store = tempStore();
    const result = await runBatch(config, ["claude", "codex"], {
      configDir,
      docker,
      sink: new SqliteTraceSink(store),
    });

    const codex = result.members.find((m) => m.agent === "codex");
    expect(codex?.error).toContain("failed to build image");
    expect(codex?.outcome).toBeUndefined();
    expect(result.members.find((m) => m.agent === "claude")?.run.status).toBe("no_mcp_called");

    const stored = store.getRun(codex?.run.id as string);
    expect(stored?.status).toBe("error");
    expect(stored?.errorClass).toBe("container");
    expect(stored?.errorMessage).toContain("failed to build image");
    expect(stored?.batchId).toBe(result.batchId);
  }, 60_000);

  test("concurrency runs agents in parallel", async () => {
    const { config, configDir } = scenario();
    const { docker } = fakeDocker();
    const store = tempStore();
    const result = await runBatch(config, ["claude", "codex"], {
      configDir,
      docker,
      concurrency: 2,
      sink: new SqliteTraceSink(store),
    });
    expect(result.members).toHaveLength(2);
    expect(store.getBatch(result.batchId)).toHaveLength(2);
  }, 60_000);
});

describe("runBatch with a failing sandbox", () => {
  test("records one run per agent, carrying the failure reason", async () => {
    const { config, configDir } = sandboxFailureScenario();
    const store = tempStore();
    const fake = fakeDocker().docker;
    const docker: Docker = async (args, options) =>
      args[0] === "start" && args[1] === "-a" && args[2]?.startsWith("tracecage-run-codex")
        ? Promise.reject(new Error("sandbox exploded"))
        : fake(args, options);
    const result = await runBatch(config, ["claude", "codex"], {
      configDir,
      docker,
      sink: new SqliteTraceSink(store),
    });
    const runs = store.listRuns({ batchId: result.batchId });
    expect(runs.map((r) => r.agent).sort()).toEqual(["claude", "codex"]);
    const failed = runs.find((r) => r.agent === "codex");
    expect(failed?.errorMessage).toBe("sandbox exploded");
    expect(result.members[1]?.run.id).toBe(failed?.id as string);
  }, 60_000);
});

function sandboxFailureScenario() {
  const workspace = tempdir("tracecage-batch-fail-");
  const path = join(workspace, "tracecage.yaml");
  writeFileSync(
    path,
    `version: 1\nname: qa\nagents: [claude, codex]\nworkspace: ${workspace.replaceAll("\\", "/")}\nprompt: p\n`,
  );
  return { config: loadConfig(path), configDir: workspace };
}

describe("batch comparison metrics", () => {
  function invocation(over: Partial<McpInvocation>): McpInvocation {
    return {
      serverName: "ref",
      transport: "stdio",
      method: "tools/call",
      latencyMs: 10,
      status: "ok",
      errorClass: null,
      createdAt: new Date().toISOString(),
      ...over,
    };
  }

  function run(over: Partial<RunRecord> = {}): RunRecord {
    return {
      id: "run-compare",
      batchId: "batch-compare",
      agent: "claude",
      scenarioName: "s",
      prompt: "p",
      status: "success",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      exitCode: 0,
      workspaceSrc: "/w",
      ...over,
    };
  }

  function memberWith(invocations: McpInvocation[], patch = "") {
    return {
      agent: "claude" as const,
      run: run(),
      outcome: {
        run: run(),
        invocations,
        diff: { filesAdded: 0, filesModified: 0, filesDeleted: 0, patch },
        runDir: "/tmp/run",
      },
    };
  }

  test("counts only tools/call and tool-level failures even when exit is zero", () => {
    const member = memberWith([
      invocation({ method: "initialize", latencyMs: 100 }),
      invocation({ method: "tools/list", latencyMs: 200 }),
      invocation({ toolName: "echo", latencyMs: 10 }),
      invocation({ toolName: "echo", latencyMs: 30, status: "error", errorClass: "tool" }),
    ]);

    const metrics = memberMetrics(member);
    expect(metrics).toMatchObject({
      protocolRequestCount: 4,
      protocolErrorCount: 0,
      toolCallCount: 2,
      failedToolCallCount: 1,
      avgToolLatencyMs: 20,
      p95ToolLatencyMs: 30,
    });
    expect(member.run.status).toBe("success");
    expect(member.run.exitCode).toBe(0);
  });

  test("prints protocol requests, tool failures, latency, diff, and exit as separate columns", () => {
    const member = memberWith([
      invocation({ method: "initialize", latencyMs: 100 }),
      invocation({ method: "tools/list", latencyMs: 200 }),
      invocation({ toolName: "echo", latencyMs: 10 }),
      invocation({ toolName: "echo", latencyMs: 30, status: "error", errorClass: "tool" }),
    ]);
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => lines.push(line);
    try {
      printComparison({ batchId: "batch-compare", members: [member] });
    } finally {
      console.log = original;
    }
    const table = lines.join("\n");
    expect(table).toMatch(/requests\s+calls\s+failed\s+tools\s+avg\s+p95\s+diff\s+exit/);
    expect(table).toMatch(/claude\s+success\s+4\s+2\s+1\s+echo\s+20ms\s+30ms\s+\+0 ~0 -0\s+0/);
  });

  test("discovery-only has zero calls and unavailable latency", () => {
    const metrics = memberMetrics(
      memberWith([
        invocation({ method: "initialize", latencyMs: 100 }),
        invocation({ method: "tools/list", latencyMs: 200 }),
      ]),
    );
    expect(metrics).toMatchObject({
      protocolRequestCount: 2,
      toolCallCount: 0,
      failedToolCallCount: 0,
      avgToolLatencyMs: null,
      p95ToolLatencyMs: null,
    });
  });

  test("transport errors are protocol errors, not tool failures", () => {
    const metrics = memberMetrics(
      memberWith([
        invocation({
          toolName: "echo",
          status: "error",
          errorClass: "transport",
          errorMessage: "server closed",
        }),
      ]),
    );
    expect(metrics.protocolErrorCount).toBe(1);
    expect(metrics.transportErrorCount).toBe(1);
    expect(metrics.jsonRpcErrorCount).toBe(0);
    expect(metrics.failedToolCallCount).toBe(0);
  });

  test("keeps an unavailable diff distinct from zero changes", () => {
    const unavailable = memberMetrics({
      agent: "codex",
      run: run({ agent: "codex", status: "error", exitCode: 1 }),
      error: "sandbox exploded",
    });
    expect(unavailable.diff).toBeNull();

    const empty = memberMetrics(memberWith([]));
    expect(empty.diff).toEqual({ filesAdded: 0, filesModified: 0, filesDeleted: 0 });
  });
});
