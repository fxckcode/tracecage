import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TraceStore, openTraceStore } from "@tracecage/core";

const stores: TraceStore[] = [];
const dirs: string[] = [];

function open(dbPath = ":memory:"): TraceStore {
  const store = openTraceStore({ dbPath });
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const RUN = { agent: "claude", scenarioName: "s", prompt: "p", workspaceSrc: "/w" };
const CALL = {
  serverName: "a",
  transport: "stdio",
  method: "tools/call",
  toolName: "echo",
  latencyMs: 10,
  status: "ok",
} as const;

describe("run history", () => {
  test("search ignores case beyond ASCII", () => {
    const store = open();
    store.createRun({ ...RUN, id: "x", scenarioName: "Ándice" });
    expect(store.listRuns({ search: "ándice" }).map((r) => r.id)).toEqual(["x"]);
    expect(store.countRuns({ search: "ándice" })).toBe(1);
  });

  test("listRuns searches ID, scenario and agent, treating wildcards as text", () => {
    const store = open();
    store.createRun({ ...RUN, id: "claude-abc", scenarioName: "echo_smoke" });
    store.createRun({ ...RUN, id: "codex-def", agent: "codex", scenarioName: "echo-smoke" });
    const ids = (search: string) => store.listRuns({ search }).map((r) => r.id);
    expect(ids(" ABC ")).toEqual(["claude-abc"]);
    expect(ids("codex")).toEqual(["codex-def"]);
    expect(ids("o_s")).toEqual(["claude-abc"]);
    expect(ids("%")).toEqual([]);
    expect(ids("  ")).toHaveLength(2);
  });

  test("countRuns ignores pagination and follows the filters", () => {
    const store = open();
    for (let i = 0; i < 5; i++) store.createRun({ ...RUN, startedAt: i });
    store.createRun({ ...RUN, agent: "codex", startedAt: 9 });
    expect(store.countRuns({ limit: 2, offset: 4 })).toBe(6);
    expect(store.countRuns({ agent: "codex" })).toBe(1);
    expect(store.countRuns({ until: 3 })).toBe(4);
    expect(store.listRuns({ until: 3 }).map((r) => r.startedAt)).toEqual([3, 2, 1, 0]);
  });

  test("latestRunsByAgent covers agents older than the newest page", () => {
    const store = open();
    store.createRun({ ...RUN, id: "old", agent: "agy", startedAt: 1 });
    for (let i = 0; i < 120; i++) store.createRun({ ...RUN, id: `n${i}`, startedAt: 10 + i });
    expect(store.latestRunsByAgent().map((r) => r.id)).toEqual(["old", "n119"]);
  });

  test("getTotals counts runs, tool calls and every server used", () => {
    const store = open();
    const run = store.createRun(RUN);
    store.recordInvocation({ ...CALL, runId: run.id });
    store.recordInvocation({ ...CALL, runId: run.id, status: "error", errorClass: "tool" });
    store.recordInvocation({ ...CALL, runId: run.id, serverName: "b", method: "tools/list" });
    expect(store.getTotals()).toEqual({
      runs: 1,
      calls: 2,
      servers: [
        { server: "a", calls: 2, errors: 1 },
        { server: "b", calls: 0, errors: 0 },
      ],
    });
  });

  test("latestCursor points at the newest rows", () => {
    const store = open();
    expect(store.latestCursor()).toEqual({ runsUpdatedAt: 0, invocationId: 0, eventId: 0 });
    const run = store.createRun(RUN);
    store.recordInvocation({ ...CALL, runId: run.id });
    store.addEvent({ runId: run.id, type: "stdout" });
    expect(store.getChangesSince(store.latestCursor())).toMatchObject({
      runs: [],
      invocations: [],
      events: [],
    });
  });
});

/** The schema as version 1 shipped it. */
const V1 = `
  CREATE TABLE runs (
    id TEXT PRIMARY KEY, batch_id TEXT, agent TEXT NOT NULL, agent_version TEXT,
    scenario_name TEXT NOT NULL, prompt TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running','success','error','no_mcp_called')),
    error_class TEXT CHECK (error_class IN ('transport','json_rpc','tool','container')),
    error_message TEXT, started_at INTEGER NOT NULL, finished_at INTEGER,
    updated_at INTEGER NOT NULL, exit_code INTEGER, workspace_src TEXT NOT NULL
  );
  CREATE INDEX idx_runs_batch_id ON runs (batch_id);
  CREATE INDEX idx_runs_status ON runs (status);
  CREATE INDEX idx_runs_agent ON runs (agent);
  CREATE INDEX idx_runs_scenario_name ON runs (scenario_name);
  CREATE INDEX idx_runs_updated_at ON runs (updated_at);
  CREATE TABLE mcp_invocations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    server_name TEXT NOT NULL,
    transport TEXT NOT NULL CHECK (transport IN ('stdio','streamable_http','sse')),
    method TEXT NOT NULL, tool_name TEXT, args_json TEXT, response_json TEXT,
    latency_ms REAL NOT NULL, status TEXT NOT NULL CHECK (status IN ('ok','error')),
    error_class TEXT CHECK (error_class IN ('transport','json_rpc','tool')),
    error_message TEXT, created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_mcp_invocations_run ON mcp_invocations (run_id, created_at);
  CREATE TABLE run_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    type TEXT NOT NULL, message TEXT, data_json TEXT, created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_run_events_run ON run_events (run_id, id);
  CREATE TABLE workspace_diffs (
    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    files_added INTEGER NOT NULL, files_modified INTEGER NOT NULL,
    files_deleted INTEGER NOT NULL, files_json TEXT NOT NULL, patch TEXT,
    created_at INTEGER NOT NULL
  );
  INSERT INTO runs (id, agent, scenario_name, prompt, status, started_at, updated_at, workspace_src)
    VALUES ('old-run', 'claude', 's', 'p', 'success', 1, 1, '/w');
  INSERT INTO mcp_invocations (run_id, server_name, transport, method, latency_ms, status, created_at)
    VALUES ('old-run', 'a', 'stdio', 'tools/call', 5, 'ok', 1);
  PRAGMA user_version = 1;
`;

describe("migration 2", () => {
  test("indexes an existing version 1 database without touching its rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "tracecage-migrate-"));
    dirs.push(dir);
    const dbPath = join(dir, "tracecage.db");
    const old = new Database(dbPath);
    old.exec(V1);
    old.close();

    const store = openTraceStore({ dbPath });
    expect(store.listRuns().map((r) => r.id)).toEqual(["old-run"]);
    expect(store.listInvocations("old-run")).toHaveLength(1);
    store.close();

    const db = new Database(dbPath);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
    const indexes = db.query("SELECT name FROM sqlite_master WHERE type = 'index'").all();
    for (const name of [
      "idx_runs_started_at",
      "idx_mcp_invocations_created_at",
      "idx_mcp_invocations_method",
      "idx_mcp_invocations_stats",
    ]) {
      expect(indexes).toContainEqual({ name });
    }
    db.close();
  });
});
