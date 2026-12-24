import { Database } from "bun:sqlite";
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
      3,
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

  test("v1 and both v2 origins converge to the exact same schema without losing data", () => {
    const v1Schema = `
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        batch_id TEXT,
        agent TEXT NOT NULL,
        agent_version TEXT,
        scenario_name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running','success','error','no_mcp_called')),
        error_class TEXT CHECK (error_class IN ('transport','json_rpc','tool','container')),
        error_message TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        updated_at INTEGER NOT NULL,
        exit_code INTEGER,
        workspace_src TEXT NOT NULL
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
        method TEXT NOT NULL,
        tool_name TEXT,
        args_json TEXT,
        response_json TEXT,
        latency_ms REAL NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ok','error')),
        error_class TEXT CHECK (error_class IN ('transport','json_rpc','tool')),
        error_message TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_mcp_invocations_run ON mcp_invocations (run_id, created_at);
      CREATE TABLE run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        message TEXT,
        data_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_run_events_run ON run_events (run_id, id);
      CREATE TABLE workspace_diffs (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        files_added INTEGER NOT NULL,
        files_modified INTEGER NOT NULL,
        files_deleted INTEGER NOT NULL,
        files_json TEXT NOT NULL,
        patch TEXT,
        created_at INTEGER NOT NULL
      );
    `;

    const paginationV2Indexes = `
      CREATE INDEX idx_runs_started_at ON runs (started_at DESC, id DESC, agent, status);
      CREATE INDEX idx_runs_agent_started ON runs (agent, started_at DESC, id DESC);
      CREATE INDEX idx_runs_status_started ON runs (status, started_at DESC, id DESC);
      CREATE INDEX idx_mcp_invocations_created ON mcp_invocations (created_at DESC, id DESC);
      CREATE INDEX idx_mcp_invocations_method_created ON mcp_invocations (method, created_at DESC, id DESC, status);
      CREATE INDEX idx_mcp_invocations_server_method_created ON mcp_invocations (server_name, method, created_at DESC, id DESC);
      CREATE INDEX idx_mcp_invocations_run_stats ON mcp_invocations (run_id, method, server_name, tool_name, status, latency_ms);
      CREATE INDEX idx_mcp_invocations_server_method_status ON mcp_invocations (server_name, method, status);
      CREATE INDEX idx_mcp_invocations_method_tool_latency ON mcp_invocations (method, server_name, tool_name, latency_ms, status);
      CREATE INDEX idx_mcp_invocations_method_latency ON mcp_invocations (method, latency_ms, status);
    `;

    const pr53V2Indexes = `
      CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs (started_at, id);
      CREATE INDEX IF NOT EXISTS idx_mcp_invocations_created_at ON mcp_invocations (created_at);
      CREATE INDEX IF NOT EXISTS idx_mcp_invocations_method ON mcp_invocations (method, created_at);
      CREATE INDEX IF NOT EXISTS idx_mcp_invocations_stats
        ON mcp_invocations (run_id, method, server_name, tool_name, status, latency_ms);
    `;

    const normalizeSql = (sql: string) => sql.replace(/\s+/g, " ").trim();
    const readSchema = (store: TraceStore) => {
      const db = (store as unknown as { db: Database }).db;
      const version = (db.query("PRAGMA user_version").get() as { user_version: number })
        .user_version;
      const objects = (
        db
          .query(
            `SELECT type, name, tbl_name, sql FROM sqlite_master
              WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
              ORDER BY type, name`,
          )
          .all() as { type: string; name: string; tbl_name: string; sql: string }[]
      ).map((row) => ({ ...row, sql: normalizeSql(row.sql) }));
      return { version, objects };
    };

    const seedOrigin = (name: string, extraSql: string, userVersion: number): string => {
      const dbPath = join(tempDir(), `${name}.db`);
      const raw = new Database(dbPath);
      raw.run(v1Schema);
      if (extraSql) raw.run(extraSql);
      raw.run(`PRAGMA user_version = ${userVersion}`);
      const insertRun = raw.prepare(
        `INSERT INTO runs (id, batch_id, agent, agent_version, scenario_name, prompt, status,
           started_at, finished_at, updated_at, exit_code, workspace_src)
         VALUES (?, NULL, ?, '1.0', ?, 'prompt', 'success', ?, ?, ?, 0, '/w')`,
      );
      insertRun.run("legacy-run-1", "legacy-agent", "old-scenario", 1000, 2000, 2000);
      insertRun.finalize();
      const insertInv = raw.prepare(
        `INSERT INTO mcp_invocations (run_id, server_name, transport, method, tool_name,
           args_json, response_json, latency_ms, status, created_at)
         VALUES ('legacy-run-1', 'ref', 'stdio', 'tools/call', 'echo', '{"a":1}', '{"ok":true}', 12, 'ok', 1500)`,
      );
      insertInv.run();
      insertInv.finalize();
      raw.close();
      return dbPath;
    };

    const freshSchema = readSchema(open({ dbPath: join(tempDir(), "fresh.db") }));
    expect(freshSchema.version).toBe(3);

    const origins = [
      { label: "plain-v1", path: seedOrigin("plain-v1", "", 1) },
      { label: "v1-preexisting-index", path: seedOrigin("v1-partial", pr53V2Indexes, 1) },
      { label: "v2-pagination", path: seedOrigin("v2-pagination", paginationV2Indexes, 2) },
      { label: "v2-pr53", path: seedOrigin("v2-pr53", pr53V2Indexes, 2) },
    ];

    for (const origin of origins) {
      const migrated = open({ dbPath: origin.path });
      const schema = readSchema(migrated);
      expect(schema).toEqual(freshSchema);

      const indexNames = schema.objects.filter((o) => o.type === "index").map((o) => o.name);
      expect(indexNames).toContain("idx_runs_started_at");
      expect(indexNames).toContain("idx_runs_agent_started");
      expect(indexNames).toContain("idx_mcp_invocations_method_created");
      expect(indexNames).toContain("idx_mcp_invocations_run_stats");
      expect(indexNames).not.toContain("idx_mcp_invocations_created_at");
      expect(indexNames).not.toContain("idx_mcp_invocations_method");
      expect(indexNames).not.toContain("idx_mcp_invocations_stats");

      const searched = migrated.searchRuns({ search: "old-scenario" });
      expect(searched.total).toBe(1);
      expect(searched.runs[0]?.id).toBe("legacy-run-1");
      expect(migrated.getOverview().agents.map((a) => a.agent)).toEqual(["legacy-agent"]);
      expect(migrated.getRunSummaries(searched.runs).get("legacy-run-1")?.invocationCount).toBe(1);
      expect(migrated.getStats().calls.calls).toBe(1);
    }
  });

  test("concurrent opens migrate safely without SQLITE_BUSY or index collision", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "concurrent-v1.db");
    const raw = new Database(dbPath);
    raw.run(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        batch_id TEXT,
        agent TEXT NOT NULL,
        agent_version TEXT,
        scenario_name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running','success','error','no_mcp_called')),
        error_class TEXT CHECK (error_class IN ('transport','json_rpc','tool','container')),
        error_message TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        updated_at INTEGER NOT NULL,
        exit_code INTEGER,
        workspace_src TEXT NOT NULL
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
        method TEXT NOT NULL,
        tool_name TEXT,
        args_json TEXT,
        response_json TEXT,
        latency_ms REAL NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ok','error')),
        error_class TEXT CHECK (error_class IN ('transport','json_rpc','tool')),
        error_message TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_mcp_invocations_run ON mcp_invocations (run_id, created_at);
      CREATE TABLE run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        message TEXT,
        data_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_run_events_run ON run_events (run_id, id);
      CREATE TABLE workspace_diffs (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        files_added INTEGER NOT NULL,
        files_modified INTEGER NOT NULL,
        files_deleted INTEGER NOT NULL,
        files_json TEXT NOT NULL,
        patch TEXT,
        created_at INTEGER NOT NULL
      );
      PRAGMA user_version = 1;
    `);
    raw.close();

    const openerScript = join(dir, "opener.ts");
    writeFileSync(
      openerScript,
      `import { openTraceStore } from ${JSON.stringify(
        `file://${import.meta.dir}/../src/index.ts`.replace(/\\/g, "/"),
      )};
const store = openTraceStore({ dbPath: process.argv[2] });
store.createRun({
  id: process.argv[3],
  agent: "claude",
  scenarioName: "concurrent-open",
  prompt: "p",
  workspaceSrc: "/w",
});
store.close();
`,
    );

    const workers = Array.from({ length: 6 }, (_, i) =>
      Bun.spawn(["bun", openerScript, dbPath, `worker-${i}`], {
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const results = await Promise.all(
      workers.map(async (proc) => ({
        code: await proc.exited,
        stderr: await new Response(proc.stderr).text(),
      })),
    );
    for (const r of results) {
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
    }

    const store = open({ dbPath });
    const db = (store as unknown as { db: Database }).db;
    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(
      3,
    );
    expect(store.searchRuns().total).toBe(6);

    // Also verify concurrent opens on a brand-new database (v0 -> v3).
    const freshDbPath = join(dir, "concurrent-v0.db");
    const freshWorkers = Array.from({ length: 6 }, (_, i) =>
      Bun.spawn(["bun", openerScript, freshDbPath, `fresh-${i}`], {
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const freshResults = await Promise.all(
      freshWorkers.map(async (proc) => ({
        code: await proc.exited,
        stderr: await new Response(proc.stderr).text(),
      })),
    );
    for (const r of freshResults) {
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
    }
    const freshStore = open({ dbPath: freshDbPath });
    expect(freshStore.searchRuns().total).toBe(6);
  }, 30000);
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

  test("searchRuns supports text search, total counts, and snapshot anchor", () => {
    const store = open({ dbPath: ":memory:" });
    const r1 = store.createRun({
      ...RUN_INPUT,
      id: "claude-01",
      agent: "claude",
      scenarioName: "alpha_100%",
      startedAt: 1000,
    });
    const r2 = store.createRun({
      ...RUN_INPUT,
      id: "codex-02",
      agent: "codex",
      scenarioName: "beta-test",
      startedAt: 2000,
    });
    const r3 = store.createRun({
      ...RUN_INPUT,
      id: "opencode-03",
      agent: "opencode",
      scenarioName: "gamma-run",
      startedAt: 3000,
    });
    store.finishRun(r2.id, { status: "error", errorClass: "tool" });

    // Full pagination and total
    const page1 = store.searchRuns({ limit: 2, offset: 0 });
    expect(page1.total).toBe(3);
    expect(page1.runs.map((r) => r.id)).toEqual([r3.id, r2.id]);
    const page2 = store.searchRuns({ limit: 2, offset: 2 });
    expect(page2.total).toBe(3);
    expect(page2.runs.map((r) => r.id)).toEqual([r1.id]);

    // Case-insensitive search across id, scenarioName, agent with wildcard escaping
    expect(store.searchRuns({ search: "ALPHA_100%" }).runs.map((r) => r.id)).toEqual([r1.id]);
    expect(store.searchRuns({ search: "codex-02" }).runs.map((r) => r.id)).toEqual([r2.id]);
    expect(store.searchRuns({ search: "OPENCODE" }).runs.map((r) => r.id)).toEqual([r3.id]);
    expect(store.searchRuns({ search: "  " }).total).toBe(3);

    // Anchor excludes newer runs created after the snapshot
    const r4 = store.createRun({
      ...RUN_INPUT,
      id: "claude-04",
      agent: "claude",
      scenarioName: "newest",
      startedAt: 4000,
    });
    const anchored = store.searchRuns({
      limit: 2,
      offset: 2,
      before: { startedAt: r3.startedAt, id: r3.id },
    });
    expect(anchored.total).toBe(3);
    expect(anchored.runs.map((r) => r.id)).toEqual([r1.id]);
    expect(store.searchRuns({ limit: 2 }).runs[0]?.id).toBe(r4.id);
  });

  test("listRuns and searchRuns ignore case beyond ASCII and compose with other filters", () => {
    const store = open({ dbPath: ":memory:" });
    store.createRun({
      ...RUN_INPUT,
      id: "run-ñ-1",
      agent: "claude",
      scenarioName: "Ándice_100%",
      startedAt: 1000,
    });
    store.createRun({
      ...RUN_INPUT,
      id: "run-cafe-2",
      agent: "CaféBot",
      scenarioName: "plain",
      startedAt: 2000,
    });

    expect(store.listRuns({ search: "ándice" }).map((r) => r.id)).toEqual(["run-ñ-1"]);
    expect(store.searchRuns({ search: "ándice_100%" })).toMatchObject({ total: 1 });
    expect(store.searchRuns({ search: "ÁNDICE" }).runs.map((r) => r.id)).toEqual(["run-ñ-1"]);
    expect(store.searchRuns({ search: "cafébot" }).runs.map((r) => r.id)).toEqual(["run-cafe-2"]);
    expect(store.searchRuns({ search: "Ñ" }).runs.map((r) => r.id)).toEqual(["run-ñ-1"]);
    expect(store.searchRuns({ search: "ándice", agent: "codex" })).toEqual({ runs: [], total: 0 });
    expect(store.searchRuns({ search: "über" })).toEqual({ runs: [], total: 0 });
  });

  test("listLatestRunsByAgent and getOverview cover whole history beyond 100 runs", () => {
    const store = open({ dbPath: ":memory:" });
    const legacy = store.createRun({
      ...RUN_INPUT,
      id: "legacy-0",
      agent: "legacy-agent",
      scenarioName: "ancient",
      startedAt: 100,
    });
    store.finishRun(legacy.id, { status: "success" });

    for (let i = 1; i <= 105; i++) {
      const r = store.createRun({
        ...RUN_INPUT,
        id: `claude-${i}`,
        agent: "claude",
        startedAt: 100 + i,
      });
      if (i === 105) {
        store.recordInvocation({
          runId: r.id,
          serverName: "ref",
          transport: "stdio",
          method: "tools/call",
          toolName: "echo",
          latencyMs: 5,
          status: "ok",
        });
      }
    }

    const agents = store.listLatestRunsByAgent();
    expect(agents.map((r) => [r.agent, r.id])).toEqual([
      ["claude", "claude-105"],
      ["legacy-agent", "legacy-0"],
    ]);

    const overview = store.getOverview();
    expect(overview.runCount).toBe(106);
    expect(overview.toolCallCount).toBe(1);
    expect(overview.servers).toEqual([{ server: "ref", calls: 1, errors: 0 }]);
    expect(overview.agents.map((r) => r.agent)).toEqual(["claude", "legacy-agent"]);
  });

  test("getRunSummaries batches summaries identically to getRunSummary", () => {
    const store = open({ dbPath: ":memory:" });
    const r1 = store.createRun({ ...RUN_INPUT, startedAt: 1000 });
    const r2 = store.createRun({ ...RUN_INPUT, startedAt: 2000 });
    for (const ms of [10, 30, 20]) {
      store.recordInvocation({
        runId: r1.id,
        serverName: "ref",
        transport: "stdio",
        method: "tools/call",
        toolName: ms === 30 ? "fail_tool" : "echo",
        latencyMs: ms,
        status: ms === 30 ? "error" : "ok",
        errorClass: ms === 30 ? "tool" : undefined,
      });
    }
    store.finishRun(r1.id, { status: "error", errorClass: "tool", finishedAt: 1500 });

    const finishedR1 = store.getRun(r1.id);
    const openR2 = store.getRun(r2.id);
    if (!finishedR1 || !openR2) throw new Error("missing runs");
    const batched = store.getRunSummaries([finishedR1, openR2]);
    expect(batched.get(r1.id)).toEqual(store.getRunSummary(r1.id));
    expect(batched.get(r2.id)).toEqual(store.getRunSummary(r2.id));
    expect(store.getRunSummaries([])).toEqual(new Map());
  });

  test("getLatestCursor returns max positions even beyond 1000 rows", () => {
    const store = open({ dbPath: ":memory:" });
    expect(store.getLatestCursor()).toEqual({ runsUpdatedAt: 0, invocationId: 0, eventId: 0 });
    const run = store.createRun(RUN_INPUT);
    const inv = store.recordInvocation({
      runId: run.id,
      serverName: "ref",
      transport: "stdio",
      method: "tools/call",
      toolName: "echo",
      latencyMs: 1,
      status: "ok",
    });
    const ev = store.addEvent({ runId: run.id, type: "info" });
    const updatedRun = store.getRun(run.id);
    if (!updatedRun) throw new Error("missing run");
    expect(store.getLatestCursor()).toEqual({
      runsUpdatedAt: updatedRun.updatedAt,
      invocationId: inv.id,
      eventId: ev.id,
    });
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
      invocationCount: 0,
      errorCount: 0,
      toolsInvoked: [],
      avgLatencyMs: null,
      p95LatencyMs: null,
      durationMs: null,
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
    expect(summary.invocationCount).toBe(20);
    expect(summary.errorCount).toBe(1);
    expect(summary.toolsInvoked.sort()).toEqual(["echo", "ping"]);
    expect(summary.avgLatencyMs).toBeCloseTo(10.5);
    expect(summary.p95LatencyMs).toBe(19);
    expect(summary.durationMs).toBeGreaterThanOrEqual(0);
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
