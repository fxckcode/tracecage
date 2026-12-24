import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  TraceRemovalError,
  type TraceStore,
  openTraceStore,
  removeTrace,
  traceRunArtifactDir,
} from "../src/index.js";

const dirs: string[] = [];
const stores: TraceStore[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tracecage-removal-"));
  dirs.push(dir);
  return dir;
}

function open(home: string): TraceStore {
  const store = openTraceStore({ home });
  stores.push(store);
  return store;
}

function artifactDir(home: string, runId: string, name = "run.json"): string {
  const dir = join(home, "runs", runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `${name}\n`);
  return dir;
}

function directoryLink(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) {
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 19) throw error;
        Bun.sleepSync(50);
      }
    }
  }
});

function finishedRun(
  store: TraceStore,
  input: {
    id: string;
    agent: string;
    batchId?: string;
    status?: "success" | "error" | "no_mcp_called";
    startedAt?: number;
    workspaceSrc?: string;
  },
) {
  const run = store.createRun({
    id: input.id,
    batchId: input.batchId,
    agent: input.agent,
    scenarioName: "echo-smoke",
    prompt: "call echo",
    workspaceSrc: input.workspaceSrc ?? "/tmp/source-workspace",
    startedAt: input.startedAt,
  });
  store.finishRun(run.id, {
    status: input.status ?? "success",
    exitCode: input.status === "error" ? 1 : 0,
    errorClass: input.status === "error" ? "container" : undefined,
  });
  return run;
}

function seedInvocation(store: TraceStore, runId: string, latencyMs = 10) {
  return store.recordInvocation({
    runId,
    serverName: "ref",
    transport: "stdio",
    method: "tools/call",
    toolName: "echo",
    args: { text: "hello" },
    response: { content: [{ type: "text", text: "hello" }] },
    latencyMs,
    status: "ok",
  });
}

describe("traceRunArtifactDir", () => {
  test("keeps run artifacts as direct children of the configured runs directory", () => {
    const home = tempDir();
    expect(traceRunArtifactDir(home, "run-one")).toBe(join(home, "runs", "run-one"));
    for (const runId of ["", ".", "..", "../outside", "nested/run", "nested\\run", "bad\0id"]) {
      expect(() => traceRunArtifactDir(home, runId)).toThrow(/unsafe run id/);
    }
  });

  test("rejects ids that Windows normalization or control characters can reinterpret", () => {
    const home = tempDir();
    for (const runId of [
      "bad:id",
      "bad\tid",
      "bad\nid",
      "bad\rid",
      "bad\u001fid",
      "bad\u007fid",
      "bad\u0085id",
      "trailing ",
      "trailing.",
      "trailing..",
    ]) {
      expect(() => traceRunArtifactDir(home, runId)).toThrow(/unsafe run id/);
    }
  });
});

describe("removeTrace", () => {
  test("removes one finished run while preserving its batch sibling and surrounding files", () => {
    const home = tempDir();
    const store = open(home);
    const workspace = tempDir();
    const authLike = tempDir();
    writeFileSync(join(workspace, "source.txt"), "source");
    writeFileSync(join(authLike, "credentials.json"), "credentials");

    const removed = finishedRun(store, {
      id: "run-one",
      agent: "claude",
      batchId: "batch-one",
      startedAt: 1000,
    });
    const kept = finishedRun(store, {
      id: "run-two",
      agent: "codex",
      batchId: "batch-one",
      status: "error",
      startedAt: 2000,
    });
    seedInvocation(store, removed.id, 10);
    seedInvocation(store, removed.id, 20);
    seedInvocation(store, kept.id, 80);
    store.addEvent({ runId: removed.id, type: "stdout", message: "remove me" });
    store.addEvent({ runId: kept.id, type: "stderr", message: "keep me" });
    store.saveDiff(removed.id, {
      files: [{ path: "out.txt", status: "added" }],
      patch: "diff --git a/out.txt b/out.txt\n",
    });
    store.saveDiff(kept.id, {
      files: [{ path: "kept.txt", status: "modified" }],
      patch: "diff --git a/kept.txt b/kept.txt\n",
    });
    const removedDir = artifactDir(home, removed.id);
    artifactDir(home, removed.id, "diff.patch");
    const keptDir = artifactDir(home, kept.id);

    const result = removeTrace({ store, home, runId: removed.id });

    expect(result).toMatchObject({
      runId: removed.id,
      artifactDir: removedDir,
      artifactsCleared: true,
      databaseCleared: true,
      failures: [],
    });
    expect(existsSync(removedDir)).toBe(false);
    expect(existsSync(keptDir)).toBe(true);

    // Detail: every SQLite row belonging to the removed run is gone.
    expect(store.getRun(removed.id)).toBeNull();
    expect(store.listInvocations(removed.id)).toEqual([]);
    expect(store.listEvents(removed.id)).toEqual([]);
    expect(store.getDiff(removed.id)).toBeNull();

    // List and detail: the sibling is intact.
    expect(store.listRuns().map((run) => run.id)).toEqual([kept.id]);
    expect(store.getRun(kept.id)?.agent).toBe("codex");
    expect(store.listInvocations(kept.id)).toHaveLength(1);
    expect(store.listEvents(kept.id)).toHaveLength(1);
    expect(store.getDiff(kept.id)?.filesModified).toBe(1);

    // Batch: one member remains and the batch itself is preserved.
    expect(store.getBatch("batch-one").map((run) => run.id)).toEqual([kept.id]);
    expect(store.listBatches()).toHaveLength(1);
    expect(store.listBatches()[0]).toMatchObject({
      batchId: "batch-one",
      agents: ["codex"],
      runCount: 1,
      statusCounts: { success: 0, error: 1, no_mcp_called: 0, running: 0 },
    });

    // Aggregates only count the surviving run and its invocations.
    const stats = store.getStats();
    expect(stats.runs).toEqual({ running: 0, success: 0, error: 1, no_mcp_called: 0 });
    expect(stats.calls).toEqual({ calls: 1, errors: 0, avgLatencyMs: 80, p95LatencyMs: 80 });
    expect(stats.agents).toEqual([
      { agent: "codex", calls: 1, errors: 0, avgLatencyMs: 80, p95LatencyMs: 80 },
    ]);

    // The source workspace and auth-volume-shaped data outside the run directory survive.
    expect(existsSync(join(workspace, "source.txt"))).toBe(true);
    expect(existsSync(join(authLike, "credentials.json"))).toBe(true);
  });

  test("refuses a repeat attempt because the trace is unknown after removal", () => {
    const home = tempDir();
    const store = open(home);
    const run = finishedRun(store, { id: "run-one", agent: "claude" });
    artifactDir(home, run.id);

    expect(removeTrace({ store, home, runId: run.id }).failures).toEqual([]);
    try {
      removeTrace({ store, home, runId: run.id });
      expect.unreachable("repeat removal should fail");
    } catch (error) {
      expect(error).toBeInstanceOf(TraceRemovalError);
      expect((error as TraceRemovalError).code).toBe("not_found");
    }
  });

  test("refuses active runs without touching SQLite rows or artifacts", () => {
    const home = tempDir();
    const store = open(home);
    const run = store.createRun({
      id: "running-one",
      agent: "claude",
      scenarioName: "echo-smoke",
      prompt: "still running",
      workspaceSrc: "/tmp/source-workspace",
    });
    const dir = artifactDir(home, run.id);

    try {
      removeTrace({ store, home, runId: run.id });
      expect.unreachable("active run should be refused");
    } catch (error) {
      expect(error).toBeInstanceOf(TraceRemovalError);
      expect((error as TraceRemovalError).code).toBe("active");
    }
    expect(store.getRun(run.id)?.status).toBe("running");
    expect(existsSync(dir)).toBe(true);
  });

  test("refuses removal when the source workspace lives inside the artifact directory", () => {
    const home = tempDir();
    const store = open(home);
    const artifact = join(home, "runs", "run-one");
    const workspace = join(artifact, "source-workspace");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "source.txt"), "source");
    const run = finishedRun(store, { id: "run-one", agent: "claude", workspaceSrc: workspace });

    try {
      removeTrace({ store, home, runId: run.id });
      expect.unreachable("workspace-overlapping removal should be refused");
    } catch (error) {
      expect(error).toBeInstanceOf(TraceRemovalError);
      expect((error as TraceRemovalError).code).toBe("unsafe_workspace");
    }
    expect(store.getRun(run.id)).not.toBeNull();
    expect(existsSync(join(workspace, "source.txt"))).toBe(true);
  });

  test("refuses a runs directory redirected outside the configured home", () => {
    const home = tempDir();
    const outside = tempDir();
    const outsideRuns = join(outside, "runs-target");
    const outsideArtifact = join(outsideRuns, "run-one");
    mkdirSync(outsideArtifact, { recursive: true });
    writeFileSync(join(outsideArtifact, "run.json"), "outside\n");
    directoryLink(outsideRuns, join(home, "runs"));
    const store = open(home);
    const run = finishedRun(store, { id: "run-one", agent: "claude" });

    try {
      removeTrace({ store, home, runId: run.id });
      expect.unreachable("redirected runs root should be refused");
    } catch (error) {
      expect(error).toBeInstanceOf(TraceRemovalError);
      expect((error as TraceRemovalError).code).toBe("unsafe_id");
    }
    expect(store.getRun(run.id)).not.toBeNull();
    expect(existsSync(join(outsideArtifact, "run.json"))).toBe(true);
  });

  test("allows a runs directory redirected inside the configured home", () => {
    const home = tempDir();
    const insideRuns = join(home, "artifact-store");
    const insideArtifact = join(insideRuns, "run-one");
    mkdirSync(insideArtifact, { recursive: true });
    writeFileSync(join(insideArtifact, "run.json"), "inside\n");
    directoryLink(insideRuns, join(home, "runs"));
    const store = open(home);
    const workspace = tempDir();
    const run = finishedRun(store, { id: "run-one", agent: "claude", workspaceSrc: workspace });

    const result = removeTrace({ store, home, runId: run.id });

    expect(result.failures).toEqual([]);
    expect(store.getRun(run.id)).toBeNull();
    expect(existsSync(insideArtifact)).toBe(false);
  });

  test("refuses a canonical workspace inside artifacts when the configured home is linked", () => {
    const root = tempDir();
    const realHome = join(root, "real-home");
    const linkedHome = join(root, "linked-home");
    mkdirSync(realHome);
    directoryLink(realHome, linkedHome);
    const artifact = join(realHome, "runs", "run-one");
    const workspace = join(artifact, "source-workspace");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "source.txt"), "source");
    const store = open(linkedHome);
    const run = finishedRun(store, { id: "run-one", agent: "claude", workspaceSrc: workspace });

    try {
      removeTrace({ store, home: linkedHome, runId: run.id });
      expect.unreachable("canonical workspace overlap should be refused");
    } catch (error) {
      expect(error).toBeInstanceOf(TraceRemovalError);
      expect((error as TraceRemovalError).code).toBe("unsafe_workspace");
    }
    expect(store.getRun(run.id)).not.toBeNull();
    expect(existsSync(join(workspace, "source.txt"))).toBe(true);
  });

  test("refuses a linked workspace whose target is inside the artifact directory", () => {
    const home = tempDir();
    const linkRoot = tempDir();
    const artifact = join(home, "runs", "run-one");
    const workspaceTarget = join(artifact, "source-workspace");
    mkdirSync(workspaceTarget, { recursive: true });
    writeFileSync(join(workspaceTarget, "source.txt"), "source");
    const workspaceLink = join(linkRoot, "workspace-link");
    directoryLink(workspaceTarget, workspaceLink);
    const store = open(home);
    const run = finishedRun(store, {
      id: "run-one",
      agent: "claude",
      workspaceSrc: workspaceLink,
    });

    try {
      removeTrace({ store, home, runId: run.id });
      expect.unreachable("linked workspace overlap should be refused");
    } catch (error) {
      expect(error).toBeInstanceOf(TraceRemovalError);
      expect((error as TraceRemovalError).code).toBe("unsafe_workspace");
    }
    expect(store.getRun(run.id)).not.toBeNull();
    expect(existsSync(join(workspaceTarget, "source.txt"))).toBe(true);
  });

  test("removes only the link when the artifact root is a directory link", () => {
    const home = tempDir();
    const targetRoot = tempDir();
    const target = join(targetRoot, "artifact-target");
    mkdirSync(target);
    writeFileSync(join(target, "run.json"), "outside\n");
    mkdirSync(join(home, "runs"), { recursive: true });
    const artifactLink = join(home, "runs", "run-one");
    directoryLink(target, artifactLink);
    const store = open(home);
    const workspace = tempDir();
    const run = finishedRun(store, { id: "run-one", agent: "claude", workspaceSrc: workspace });

    const result = removeTrace({ store, home, runId: run.id });

    expect(result.failures).toEqual([]);
    expect(existsSync(artifactLink)).toBe(false);
    expect(existsSync(join(target, "run.json"))).toBe(true);
    expect(store.getRun(run.id)).toBeNull();
  });

  test("does not follow a directory link nested inside the artifact directory", () => {
    const home = tempDir();
    const targetRoot = tempDir();
    const target = join(targetRoot, "nested-target");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "keep\n");
    const artifact = artifactDir(home, "run-one");
    directoryLink(target, join(artifact, "nested-link"));
    const store = open(home);
    const workspace = tempDir();
    const run = finishedRun(store, { id: "run-one", agent: "claude", workspaceSrc: workspace });

    const result = removeTrace({ store, home, runId: run.id });

    expect(result.failures).toEqual([]);
    expect(existsSync(artifact)).toBe(false);
    expect(existsSync(join(target, "keep.txt"))).toBe(true);
    expect(store.getRun(run.id)).toBeNull();
  });

  test("removes a database row through a linked home when artifacts are missing", () => {
    const root = tempDir();
    const realHome = join(root, "real-home");
    const linkedHome = join(root, "linked-home");
    mkdirSync(realHome);
    directoryLink(realHome, linkedHome);
    const store = open(linkedHome);
    const workspace = join(root, "missing-workspace");
    const run = finishedRun(store, { id: "run-one", agent: "claude", workspaceSrc: workspace });

    const result = removeTrace({ store, home: linkedHome, runId: run.id });

    expect(result.failures).toEqual([]);
    expect(store.getRun(run.id)).toBeNull();
  });

  test("refuses traversal ids without deleting inside or outside the configured home", () => {
    const home = tempDir();
    const store = open(home);
    const insideTarget = join(home, "inside-target");
    const outsideTarget = resolve(home, "runs", "../../outside-target");
    writeFileSync(insideTarget, "inside");
    writeFileSync(outsideTarget, "outside");

    for (const [index, runId] of ["../inside-target", "../../outside-target"].entries()) {
      const run = finishedRun(store, { id: runId, agent: `agent-${index}` });
      try {
        removeTrace({ store, home, runId: run.id });
        expect.unreachable("traversal id should be refused");
      } catch (error) {
        expect(error).toBeInstanceOf(TraceRemovalError);
        expect((error as TraceRemovalError).code).toBe("unsafe_id");
      }
      expect(store.getRun(run.id)).not.toBeNull();
    }
    expect(existsSync(insideTarget)).toBe(true);
    expect(existsSync(outsideTarget)).toBe(true);
  });

  test("reports artifact failure before touching SQLite and can be retried", () => {
    const home = tempDir();
    const store = open(home);
    const run = finishedRun(store, { id: "run-one", agent: "claude" });
    const dir = artifactDir(home, run.id);

    const failed = removeTrace({
      store,
      home,
      runId: run.id,
      removeDirectory: () => {
        throw new Error("artifact is locked");
      },
    });
    expect(failed).toMatchObject({ artifactsCleared: false, databaseCleared: false });
    expect(failed.failures).toEqual([
      { target: "artifacts", message: expect.stringContaining("artifact is locked") },
    ]);
    expect(store.getRun(run.id)).not.toBeNull();
    expect(existsSync(dir)).toBe(true);

    const retried = removeTrace({ store, home, runId: run.id });
    expect(retried.failures).toEqual([]);
    expect(store.getRun(run.id)).toBeNull();
    expect(existsSync(dir)).toBe(false);
  });

  test("reports database failure after clearing artifacts and retries only the remainder", () => {
    const home = tempDir();
    const store = open(home);
    const run = finishedRun(store, { id: "run-one", agent: "claude" });
    const dir = artifactDir(home, run.id);
    const originalDelete = store.deleteRun.bind(store);
    store.deleteRun = () => {
      throw new Error("database is readonly");
    };

    const failed = removeTrace({ store, home, runId: run.id });
    expect(failed).toMatchObject({ artifactsCleared: true, databaseCleared: false });
    expect(failed.failures).toEqual([
      { target: "database", message: expect.stringContaining("database is readonly") },
    ]);
    expect(existsSync(dir)).toBe(false);
    expect(store.getRun(run.id)).not.toBeNull();

    store.deleteRun = originalDelete;
    const retried = removeTrace({ store, home, runId: run.id });
    expect(retried.failures).toEqual([]);
    expect(store.getRun(run.id)).toBeNull();
  });
});
