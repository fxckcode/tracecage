import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Docker,
  type DockerOptions,
  SqliteTraceSink,
  type TraceStore,
  loadConfig,
  openTraceStore,
} from "@tracecage/core";
import { runBatch } from "../src/batch.js";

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
