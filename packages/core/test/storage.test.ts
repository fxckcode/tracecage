import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChangeCursor,
  type RunErrorClass,
  type TraceStore,
  defaultRedactor,
  openTraceStore,
  resolveTraceCageHome,
} from "../src/index.js";

const dirs: string[] = [];
const stores: TraceStore[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tracecage-test-"));
  dirs.push(dir);
  return dir;
}

function open(opts: Parameters<typeof openTraceStore>[0]): TraceStore {
  const store = openTraceStore(opts);
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) {
    // SQLite can briefly keep -wal/-shm handles after close() on Windows; retry.
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        rmSync(d, { recursive: true, force: true });
        break;
      } catch (e) {
        if (attempt === 29) throw e;
        Bun.sleepSync(100);
      }
    }
  }
});

const RUN_INPUT = {
  agent: "claude",
  scenarioName: "echo-smoke",
  prompt: "hello",
  workspaceSrc: "/tmp/ws",
};

describe("resolveTraceCageHome", () => {
  test("respects TRACECAGE_HOME and defaults to ~/.tracecage", () => {
    expect(resolveTraceCageHome({ TRACECAGE_HOME: "custom/dir" })).toBe("custom/dir");
    expect(resolveTraceCageHome({})).toContain(".tracecage");
  });
});

describe("openTraceStore", () => {
  test("creates tracecage.db under TRACECAGE_HOME", () => {
    const home = tempDir();
    open({ home });
    expect(existsSync(join(home, "tracecage.db"))).toBe(true);
  });

  test("uses WAL journal mode", () => {
    const store = open({ dbPath: ":memory:" });
    const row = (store as unknown as { db: Database }).db.query("PRAGMA journal_mode").get() as {
      journal_mode: string;
    };
    // in-memory databases report "memory"; use a file for the WAL check
    store.close();
    const dir = tempDir();
    const fileStore = open({ home: dir });
    const fileDb = (fileStore as unknown as { db: Database }).db;
    expect(
      (fileDb.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode,
    ).toBe("wal");
    expect(row.journal_mode).toBe("memory");
  });

  test("migrations are idempotent across reopens", () => {
    const dbPath = join(tempDir(), "tracecage.db");
    const first = open({ dbPath });
    first.createRun(RUN_INPUT);
    first.close();

    const second = open({ dbPath });
    const db = (second as unknown as { db: Database }).db;
    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(
      1,
    );
    const tables = (
      db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
        name: string;
      }[]
    ).map((r) => r.name);
    for (const t of ["runs", "mcp_invocations", "run_events", "workspace_diffs"]) {
      expect(tables).toContain(t);
    }
    expect(second.listRuns()).toHaveLength(1);
  });
});

describe("runs", () => {
  test("create/finish/get lifecycle with error-class roundtrip", () => {
    const store = open({ dbPath: ":memory:" });
    const run = store.createRun(RUN_INPUT);
    expect(run.status).toBe("running");
    expect(store.getRun(run.id)?.id).toBe(run.id);

    const classes: RunErrorClass[] = ["transport", "json_rpc", "tool", "container"];
    for (const cls of classes) {
      const r = store.createRun(RUN_INPUT);
      const finished = store.finishRun(r.id, {
        status: "error",
        exitCode: 1,
        errorClass: cls,
        errorMessage: `failed: ${cls}`,
      });
      expect(finished.errorClass).toBe(cls);
      expect(finished.status).toBe("error");
      expect(finished.finishedAt).not.toBeNull();
    }

    const ok = store.finishRun(store.createRun(RUN_INPUT).id, {
      status: "success",
      exitCode: 0,
      agentVersion: "2.0.0",
    });
    expect(ok.agentVersion).toBe("2.0.0");

    expect(() => store.finishRun(run.id, { status: "nope" as never })).toThrow(/Invalid/);
    expect(() =>
      store.finishRun(run.id, { status: "error", errorClass: "bogus" as never }),
    ).toThrow(/Invalid/);
  });

  test("listRuns filters", () => {
    const store = open({ dbPath: ":memory:" });
    store.createRun({ ...RUN_INPUT, agent: "claude", batchId: "b1" });
    store.createRun({ ...RUN_INPUT, agent: "codex", batchId: "b1" });
    store.createRun({ ...RUN_INPUT, agent: "claude", scenarioName: "other", batchId: "b2" });

    expect(store.listRuns()).toHaveLength(3);
    expect(store.listRuns({ agent: "claude" })).toHaveLength(2);
    expect(store.listRuns({ batchId: "b1" })).toHaveLength(2);
    expect(store.listRuns({ scenario: "other" })).toHaveLength(1);
    expect(store.listRuns({ status: "running" })).toHaveLength(3);
    expect(store.listRuns({ limit: 2 })).toHaveLength(2);
    expect(store.listRuns({ limit: 2, offset: 2 })).toHaveLength(1);
    expect(() => store.listRuns({ status: "bogus" as never })).toThrow(/Invalid/);
  });
});

describe("invocations", () => {
  test("records and lists with error classes", () => {
    const store = open({ dbPath: ":memory:" });
    const run = store.createRun(RUN_INPUT);
    const inv = store.recordInvocation({
      runId: run.id,
      serverName: "ref",
      transport: "stdio",
      method: "tools/call",
      toolName: "echo",
      args: { text: "hi" },
      response: { ok: true },
      latencyMs: 12.5,
      status: "ok",
    });
    expect(inv.args).toEqual({ text: "hi" });
    expect(inv.id).toBeGreaterThan(0);

    for (const cls of ["transport", "json_rpc", "tool"] as const) {
      const e = store.recordInvocation({
        runId: run.id,
        serverName: "ref",
        transport: "streamable_http",
        method: "tools/call",
        latencyMs: 1,
        status: "error",
        errorClass: cls,
        errorMessage: cls,
      });
      expect(e.errorClass).toBe(cls);
    }

    expect(store.listInvocations(run.id)).toHaveLength(4);
    expect(() =>
      store.recordInvocation({
        runId: run.id,
        serverName: "ref",
        transport: "bogus" as never,
        method: "m",
        latencyMs: 1,
        status: "ok",
      }),
    ).toThrow(/Invalid/);
    expect(() =>
      store.recordInvocation({
        runId: run.id,
        serverName: "ref",
        transport: "stdio",
        method: "m",
        latencyMs: 1,
        status: "error",
        errorClass: "container" as never,
      }),
    ).toThrow(/Invalid/);
  });

  test("redaction masks nested sensitive keys and honors custom redactors", () => {
    const store = open({ dbPath: ":memory:" });
    const run = store.createRun(RUN_INPUT);
    const inv = store.recordInvocation({
      runId: run.id,
      serverName: "ref",
      transport: "stdio",
      method: "tools/call",
      args: { creds: { api_key: "abc", nested: { password: "x" } }, safe: 1 },
      response: { authorization: "Bearer t", ok: true },
      latencyMs: 1,
      status: "ok",
    });
    expect(inv.args).toEqual({
      creds: { api_key: "[REDACTED]", nested: { password: "[REDACTED]" } },
      safe: 1,
    });
    expect(inv.response).toEqual({ authorization: "[REDACTED]", ok: true });

    const custom = open({
      dbPath: ":memory:",
      redactor: () => "CUSTOM",
    });
    const inv2 = custom.recordInvocation({
      runId: custom.createRun(RUN_INPUT).id,
      serverName: "ref",
      transport: "stdio",
      method: "m",
      args: { a: 1 },
      latencyMs: 1,
      status: "ok",
    });
    expect(inv2.args).toBe("CUSTOM");

    expect(
      defaultRedactor({ token: "t" }, { field: "args", serverName: "s", toolName: null }),
    ).toEqual({ token: "[REDACTED]" });
  });
});

describe("events and diffs", () => {
  test("addEvent/listEvents with afterId", () => {
    const store = open({ dbPath: ":memory:" });
    const run = store.createRun(RUN_INPUT);
    const e1 = store.addEvent({ runId: run.id, type: "container_start", message: "up" });
    const e2 = store.addEvent({ runId: run.id, type: "stdout", data: { line: "hi" } });
    expect(store.listEvents(run.id)).toHaveLength(2);
    expect(store.listEvents(run.id, { afterId: e1.id })[0]?.id).toBe(e2.id);
    expect(e2.data).toEqual({ line: "hi" });
  });

  test("saveDiff computes counts and upserts", () => {
    const store = open({ dbPath: ":memory:" });
    const run = store.createRun(RUN_INPUT);
    const diff = store.saveDiff(run.id, {
      files: [
        { path: "a.txt", status: "added" },
        { path: "b.txt", status: "modified" },
        { path: "c.txt", status: "deleted" },
        { path: "d.txt", status: "added" },
      ],
      patch: "diff...",
    });
    expect(diff.filesAdded).toBe(2);
    expect(diff.filesModified).toBe(1);
    expect(diff.filesDeleted).toBe(1);
    expect(diff.files).toHaveLength(4);

    store.saveDiff(run.id, { files: [{ path: "a.txt", status: "modified" }] });
    const updated = store.getDiff(run.id);
    expect(updated?.filesModified).toBe(1);
    expect(updated?.filesAdded).toBe(0);
    expect(updated?.patch).toBeNull();
  });
});

describe("getRunSummary", () => {
  test("computes counts, tools, and latencies", () => {
    const store = open({ dbPath: ":memory:" });
    const run = store.createRun(RUN_INPUT);
    const empty = store.getRunSummary(run.id);
    expect(empty).toEqual({
      protocolRequestCount: 0,
      protocolErrorCount: 0,
      transportErrorCount: 0,
      jsonRpcErrorCount: 0,
      toolCallCount: 0,
      failedToolCallCount: 0,
      toolsInvoked: [],
      avgToolLatencyMs: null,
      p95ToolLatencyMs: null,
      durationMs: null,
    });

    store.recordInvocation({
      runId: run.id,
      serverName: "ref",
      transport: "stdio",
      method: "initialize",
      latencyMs: 100,
      status: "ok",
    });
    store.recordInvocation({
      runId: run.id,
      serverName: "ref",
      transport: "stdio",
      method: "tools/list",
      latencyMs: 200,
      status: "ok",
    });
    for (let i = 1; i <= 20; i++) {
      store.recordInvocation({
        runId: run.id,
        serverName: "ref",
        transport: "stdio",
        method: "tools/call",
        toolName: i % 2 === 0 ? "echo" : "ping",
        latencyMs: i,
        status: i === 20 ? "error" : "ok",
        errorClass: i === 20 ? "tool" : undefined,
      });
    }
    store.finishRun(run.id, { status: "success" });

    const summary = store.getRunSummary(run.id);
    expect(summary.protocolRequestCount).toBe(22);
    expect(summary.protocolErrorCount).toBe(0);
    expect(summary.toolCallCount).toBe(20);
    expect(summary.failedToolCallCount).toBe(1);
    expect(summary.toolsInvoked.sort()).toEqual(["echo", "ping"]);
    expect(summary.avgToolLatencyMs).toBeCloseTo(10.5);
    expect(summary.p95ToolLatencyMs).toBe(19);
    expect(summary.durationMs).toBeGreaterThanOrEqual(0);
  });
  test("initialize plus discovery plus two calls exposes the issue #47 contract", () => {
    const store = open({ dbPath: ":memory:" });
    const run = store.createRun(RUN_INPUT);
    const record = (over: Partial<Parameters<TraceStore["recordInvocation"]>[0]>) =>
      store.recordInvocation({
        runId: run.id,
        serverName: "ref",
        transport: "stdio",
        method: "tools/call",
        latencyMs: 1,
        status: "ok",
        ...over,
      });
    record({ method: "initialize", toolName: undefined, latencyMs: 100 });
    record({ method: "tools/list", toolName: undefined, latencyMs: 200 });
    record({ toolName: "echo", latencyMs: 10 });
    record({ toolName: "echo", latencyMs: 30, status: "error", errorClass: "tool" });
    store.finishRun(run.id, { status: "success", exitCode: 0 });

    expect(store.getRunSummary(run.id)).toMatchObject({
      protocolRequestCount: 4,
      protocolErrorCount: 0,
      toolCallCount: 2,
      failedToolCallCount: 1,
      avgToolLatencyMs: 20,
      p95ToolLatencyMs: 30,
    });
  });

  test("transport and JSON-RPC errors are distinct from tool failures", () => {
    const store = open({ dbPath: ":memory:" });
    const run = store.createRun(RUN_INPUT);
    for (const errorClass of ["transport", "json_rpc", "tool"] as const) {
      store.recordInvocation({
        runId: run.id,
        serverName: "ref",
        transport: "stdio",
        method: "tools/call",
        toolName: "echo",
        latencyMs: 1,
        status: "error",
        errorClass,
      });
    }
    const summary = store.getRunSummary(run.id);
    expect(summary).toMatchObject({
      protocolErrorCount: 2,
      transportErrorCount: 1,
      jsonRpcErrorCount: 1,
      toolCallCount: 3,
      failedToolCallCount: 1,
    });
  });
});

describe("getChangesSince", () => {
  test("cursor advances and only returns new rows", () => {
    const store = open({ dbPath: ":memory:" });
    let cursor: ChangeCursor = { runsUpdatedAt: 0, invocationId: 0, eventId: 0 };

    const run = store.createRun(RUN_INPUT);
    store.addEvent({ runId: run.id, type: "info" });
    let changes = store.getChangesSince(cursor);
    expect(changes.runs).toHaveLength(1);
    expect(changes.events).toHaveLength(1);
    cursor = changes.cursor;

    changes = store.getChangesSince(cursor);
    expect(changes.runs).toHaveLength(0);
    expect(changes.events).toHaveLength(0);

    store.recordInvocation({
      runId: run.id,
      serverName: "ref",
      transport: "stdio",
      method: "m",
      latencyMs: 1,
      status: "ok",
    });
    changes = store.getChangesSince(cursor);
    expect(changes.invocations).toHaveLength(1);
    expect(changes.invocations[0]?.id).toBe(changes.cursor.invocationId);
  });

  test("saveDiff advances runs.updated_at so getChangesSince emits the run", () => {
    const store = open({ dbPath: ":memory:" });
    const run = store.createRun(RUN_INPUT);
    store.finishRun(run.id, { status: "success", exitCode: 0 });
    const cursor = store.getChangesSince({
      runsUpdatedAt: 0,
      invocationId: 0,
      eventId: 0,
    }).cursor;

    store.saveDiff(run.id, {
      files: [{ path: "after.txt", status: "added" }],
      patch: "diff --git a/after.txt b/after.txt\nnew file mode 100644\n+hi\n",
    });

    const changes = store.getChangesSince(cursor);
    expect(changes.runs.map((r) => r.id)).toEqual([run.id]);
    expect(changes.cursor.runsUpdatedAt).toBeGreaterThan(cursor.runsUpdatedAt);
  });

  test("runs finished in the same tick are all returned across polls", () => {
    const store = open({ dbPath: ":memory:" });
    const r1 = store.createRun(RUN_INPUT);
    const r2 = store.createRun(RUN_INPUT);

    let cursor = store.getChangesSince({
      runsUpdatedAt: 0,
      invocationId: 0,
      eventId: 0,
    }).cursor;

    const realNow = Date.now;
    const fixed = realNow();
    Date.now = () => fixed;
    try {
      store.finishRun(r1.id, { status: "success" });
      store.finishRun(r2.id, { status: "error", errorClass: "tool" });
    } finally {
      Date.now = realNow;
    }

    const first = store.getChangesSince(cursor);
    expect(first.runs).toHaveLength(2);
    const seen = new Set(first.runs.map((r) => r.id));
    cursor = first.cursor;
    const second = store.getChangesSince(cursor);
    for (const r of second.runs) seen.add(r.id);
    expect(seen).toEqual(new Set([r1.id, r2.id]));
    expect(second.runs).toHaveLength(0);
  });
});

describe("concurrent writers", () => {
  test("a second instance and a spawned process write without SQLITE_BUSY", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "tracecage.db");
    const storeA = open({ dbPath });
    const run = storeA.createRun(RUN_INPUT);
    const storeB = open({ dbPath });

    const N = 20;
    const workerScript = join(dir, "writer.ts");
    writeFileSync(
      workerScript,
      `import { openTraceStore } from ${JSON.stringify(
        `file://${import.meta.dir}/../src/index.ts`.replace(/\\/g, "/"),
      )};
const store = openTraceStore({ dbPath: process.argv[2] });
for (let i = 0; i < ${N}; i++) {
  store.recordInvocation({
    runId: process.argv[3] as string,
    serverName: "worker",
    transport: "stdio",
    method: "tools/call",
    latencyMs: i,
    status: "ok",
  });
}
store.close();
`,
    );

    const proc = Bun.spawn(["bun", workerScript, dbPath, run.id], { stdout: "ignore" });
    for (let i = 0; i < N; i++) {
      storeB.recordInvocation({
        runId: run.id,
        serverName: "main",
        transport: "stdio",
        method: "tools/call",
        latencyMs: i,
        status: "ok",
      });
    }
    const exit: number = await proc.exited;
    expect(exit).toBe(0);

    const all = storeA.listInvocations(run.id);
    expect(all).toHaveLength(2 * N);
    expect(all.filter((i) => i.serverName === "worker")).toHaveLength(N);
    expect(all.filter((i) => i.serverName === "main")).toHaveLength(N);
  }, 30000);
});
