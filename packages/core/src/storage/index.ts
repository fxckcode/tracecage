import { Database, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// ---------- types ----------

export type RunStatus = "running" | "success" | "error" | "no_mcp_called";
export type RunErrorClass = "transport" | "json_rpc" | "tool" | "container";
export type InvocationErrorClass = "transport" | "json_rpc" | "tool";
export type McpTransport = "stdio" | "streamable_http" | "sse";

const RUN_STATUSES: readonly RunStatus[] = ["running", "success", "error", "no_mcp_called"];
const RUN_ERROR_CLASSES: readonly RunErrorClass[] = ["transport", "json_rpc", "tool", "container"];
const INVOCATION_ERROR_CLASSES: readonly InvocationErrorClass[] = ["transport", "json_rpc", "tool"];
const MCP_TRANSPORTS: readonly McpTransport[] = ["stdio", "streamable_http", "sse"];

export interface Run {
  id: string;
  batchId: string | null;
  agent: string;
  agentVersion: string | null;
  scenarioName: string;
  prompt: string;
  status: RunStatus;
  errorClass: RunErrorClass | null;
  errorMessage: string | null;
  startedAt: number;
  finishedAt: number | null;
  updatedAt: number;
  exitCode: number | null;
  workspaceSrc: string;
}

export interface McpInvocation {
  id: number;
  runId: string;
  serverName: string;
  transport: McpTransport;
  method: string;
  toolName: string | null;
  args: unknown;
  response: unknown;
  latencyMs: number;
  status: "ok" | "error";
  errorClass: InvocationErrorClass | null;
  errorMessage: string | null;
  createdAt: number;
}

export interface RunEvent {
  id: number;
  runId: string;
  type: string;
  message: string | null;
  data: unknown;
  createdAt: number;
}

export interface DiffFile {
  path: string;
  status: "added" | "modified" | "deleted";
}

export interface WorkspaceDiff {
  runId: string;
  filesAdded: number;
  filesModified: number;
  filesDeleted: number;
  files: DiffFile[];
  patch: string | null;
  createdAt: number;
}

export interface BatchInfo {
  batchId: string;
  scenarioName: string;
  startedAt: number;
  agents: string[];
  runCount: number;
  statusCounts: { success: number; error: number; no_mcp_called: number; running: number };
}

export interface RunSummary {
  invocationCount: number;
  errorCount: number;
  toolsInvoked: string[];
  avgLatencyMs: number | null;
  p95LatencyMs: number | null;
  durationMs: number | null;
}

export interface ChangeCursor {
  runsUpdatedAt: number;
  invocationId: number;
  eventId: number;
}

export interface Changes {
  runs: Run[];
  invocations: McpInvocation[];
  events: RunEvent[];
  cursor: ChangeCursor;
}

export interface CreateRunInput {
  /** Explicit run id (e.g. assigned by the runner); defaults to a random UUID. */
  id?: string;
  agent: string;
  scenarioName: string;
  prompt: string;
  workspaceSrc: string;
  batchId?: string;
  agentVersion?: string;
  /** Epoch ms; defaults to Date.now(). */
  startedAt?: number;
}

export interface FinishRunInput {
  status: Exclude<RunStatus, "running">;
  exitCode?: number;
  errorClass?: RunErrorClass;
  errorMessage?: string;
  agentVersion?: string;
  /** Epoch ms; defaults to Date.now(). */
  finishedAt?: number;
}

export interface RecordInvocationInput {
  runId: string;
  serverName: string;
  transport: McpTransport;
  method: string;
  toolName?: string;
  args?: unknown;
  response?: unknown;
  latencyMs: number;
  status: "ok" | "error";
  errorClass?: InvocationErrorClass;
  errorMessage?: string;
  /** Epoch ms; defaults to Date.now(). */
  createdAt?: number;
}

export interface AddEventInput {
  runId: string;
  type: string;
  message?: string;
  data?: unknown;
}

export interface RunAnchor {
  startedAt: number;
  id: string;
}

export interface ListRunsOptions {
  agent?: string;
  status?: RunStatus;
  scenario?: string;
  batchId?: string;
  /** Case-insensitive text matched against run id, scenario name, and agent. */
  search?: string;
  /**
   * Inclusive upper bound on `(startedAt, id)` in `started_at DESC, id DESC` order,
   * keeping paginated views pinned while newer runs arrive.
   */
  before?: RunAnchor;
  limit?: number;
  offset?: number;
}

export interface RunSearchResult {
  runs: Run[];
  total: number;
}

/** Lightweight history-wide counts and latest agent runs for navigation, without percentiles. */
export interface HistoryOverview {
  runCount: number;
  toolCallCount: number;
  servers: { server: string; calls: number; errors: number }[];
  /** Most recent run of every agent across the whole history, alphabetical by agent. */
  agents: Run[];
}

export interface SearchInvocationsOptions {
  method?: string;
  status?: "ok" | "error";
  server?: string;
  tool?: string;
  /** Case-insensitive text matched against the tool, payloads and error message. */
  search?: string;
  limit?: number;
  offset?: number;
}

/** An invocation plus the run fields needed to show it outside that run. */
export interface InvocationMatch extends McpInvocation {
  agent: string;
  scenarioName: string;
}

export interface LatencyStats {
  calls: number;
  errors: number;
  avgLatencyMs: number | null;
  p95LatencyMs: number | null;
}

/** Aggregates over runs; latency and call counts only consider `tools/call`. */
export interface TraceStats {
  runs: Record<RunStatus, number>;
  calls: LatencyStats;
  tools: ({ server: string; tool: string } & LatencyStats)[];
  servers: { server: string; calls: number; errors: number }[];
  agents: ({ agent: string } & LatencyStats)[];
  /** Runs per local calendar day (`YYYY-MM-DD`), oldest first; days without runs are omitted. */
  days: ({ day: string } & Record<RunStatus, number>)[];
}

// ---------- redaction ----------

export interface RedactorContext {
  field: "args" | "response";
  serverName: string;
  toolName: string | null;
}

export type Redactor = (value: unknown, ctx: RedactorContext) => unknown;

const SENSITIVE_KEY = /(token|secret|password|passwd|api[_-]?key|authorization|cookie)/i;
const REDACTED = "[REDACTED]";

function redactValue(value: unknown, keyHint: string | null): unknown {
  if (keyHint !== null && SENSITIVE_KEY.test(keyHint)) return REDACTED;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, null));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(v, k);
    }
    return out;
  }
  return value;
}

/** Deep-clones a value and replaces entries whose key looks like a credential. */
export const defaultRedactor: Redactor = (value) => redactValue(value, null);

// ---------- paths ----------

/** Directory holding TraceCage state: $TRACECAGE_HOME or ~/.tracecage. */
export function resolveTraceCageHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.TRACECAGE_HOME ?? join(homedir(), ".tracecage");
}

// ---------- migrations ----------

interface Migration {
  version: number;
  name: string;
  sql: string;
}

const CANONICAL_HISTORY_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs (started_at DESC, id DESC, agent, status);
  CREATE INDEX IF NOT EXISTS idx_runs_agent_started ON runs (agent, started_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_runs_status_started ON runs (status, started_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_mcp_invocations_created ON mcp_invocations (created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_mcp_invocations_method_created ON mcp_invocations (method, created_at DESC, id DESC, status);
  CREATE INDEX IF NOT EXISTS idx_mcp_invocations_server_method_created ON mcp_invocations (server_name, method, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_mcp_invocations_run_stats ON mcp_invocations (run_id, method, server_name, tool_name, status, latency_ms);
  CREATE INDEX IF NOT EXISTS idx_mcp_invocations_server_method_status ON mcp_invocations (server_name, method, status);
  CREATE INDEX IF NOT EXISTS idx_mcp_invocations_method_tool_latency ON mcp_invocations (method, server_name, tool_name, latency_ms, status);
  CREATE INDEX IF NOT EXISTS idx_mcp_invocations_method_latency ON mcp_invocations (method, latency_ms, status);
`;

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "init",
    sql: `
      CREATE TABLE IF NOT EXISTS runs (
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
      CREATE INDEX IF NOT EXISTS idx_runs_batch_id ON runs (batch_id);
      CREATE INDEX IF NOT EXISTS idx_runs_status ON runs (status);
      CREATE INDEX IF NOT EXISTS idx_runs_agent ON runs (agent);
      CREATE INDEX IF NOT EXISTS idx_runs_scenario_name ON runs (scenario_name);
      CREATE INDEX IF NOT EXISTS idx_runs_updated_at ON runs (updated_at);

      CREATE TABLE IF NOT EXISTS mcp_invocations (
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
      CREATE INDEX IF NOT EXISTS idx_mcp_invocations_run ON mcp_invocations (run_id, created_at);

      CREATE TABLE IF NOT EXISTS run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        message TEXT,
        data_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_run_events_run ON run_events (run_id, id);

      CREATE TABLE IF NOT EXISTS workspace_diffs (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        files_added INTEGER NOT NULL,
        files_modified INTEGER NOT NULL,
        files_deleted INTEGER NOT NULL,
        files_json TEXT NOT NULL,
        patch TEXT,
        created_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: "pagination_and_stats_indexes",
    sql: CANONICAL_HISTORY_INDEXES,
  },
  {
    version: 3,
    name: "converge_v2_indexes",
    // Databases already at user_version 2 from either feat/44-pagination or feat/44-paginate-runs
    // (PR #53) may hold different index names or a narrower idx_runs_started_at definition.
    // Drop the divergent indexes and ensure the canonical index set exists identically everywhere.
    sql: `
      DROP INDEX IF EXISTS idx_runs_started_at;
      DROP INDEX IF EXISTS idx_mcp_invocations_created_at;
      DROP INDEX IF EXISTS idx_mcp_invocations_method;
      DROP INDEX IF EXISTS idx_mcp_invocations_stats;
      ${CANONICAL_HISTORY_INDEXES}
    `,
  },
];

// ---------- row mapping ----------

interface SummaryRow {
  run_id?: string;
  tool_name: string | null;
  latency_ms: number;
  status: string;
}

/** Exact nearest-rank p95 over a sorted ascending array of latencies. */
function sortedP95(sorted: ArrayLike<number>): number | null {
  const n = sorted.length;
  return n > 0 ? (sorted[Math.ceil(0.95 * n) - 1] ?? null) : null;
}

function escapeLike(value: string): string {
  return `%${value.replace(/[\\%_]/g, "\\$&")}%`;
}

function buildRunSummary(run: Run | null, rows: readonly SummaryRow[]): RunSummary {
  const n = rows.length;
  let errorCount = 0;
  let sum = 0;
  const tools = new Set<string>();
  for (const row of rows) {
    sum += row.latency_ms;
    if (row.status === "error") errorCount += 1;
    if (row.tool_name !== null) tools.add(row.tool_name);
  }
  return {
    invocationCount: n,
    errorCount,
    toolsInvoked: [...tools],
    avgLatencyMs: n > 0 ? sum / n : null,
    p95LatencyMs: n > 0 ? (rows[Math.ceil(0.95 * n) - 1]?.latency_ms ?? null) : null,
    durationMs:
      run?.finishedAt !== null && run?.finishedAt !== undefined && run
        ? run.finishedAt - run.startedAt
        : null,
  };
}

function toRun(row: Record<string, unknown>): Run {
  return {
    id: row.id as string,
    batchId: (row.batch_id as string | null) ?? null,
    agent: row.agent as string,
    agentVersion: (row.agent_version as string | null) ?? null,
    scenarioName: row.scenario_name as string,
    prompt: row.prompt as string,
    status: row.status as RunStatus,
    errorClass: (row.error_class as RunErrorClass | null) ?? null,
    errorMessage: (row.error_message as string | null) ?? null,
    startedAt: row.started_at as number,
    finishedAt: (row.finished_at as number | null) ?? null,
    updatedAt: row.updated_at as number,
    exitCode: (row.exit_code as number | null) ?? null,
    workspaceSrc: row.workspace_src as string,
  };
}

function parseJson(text: string | null): unknown {
  return text === null ? null : JSON.parse(text);
}

function toInvocation(row: Record<string, unknown>): McpInvocation {
  return {
    id: row.id as number,
    runId: row.run_id as string,
    serverName: row.server_name as string,
    transport: row.transport as McpTransport,
    method: row.method as string,
    toolName: (row.tool_name as string | null) ?? null,
    args: parseJson(row.args_json as string | null),
    response: parseJson(row.response_json as string | null),
    latencyMs: row.latency_ms as number,
    status: row.status as "ok" | "error",
    errorClass: (row.error_class as InvocationErrorClass | null) ?? null,
    errorMessage: (row.error_message as string | null) ?? null,
    createdAt: row.created_at as number,
  };
}

function toEvent(row: Record<string, unknown>): RunEvent {
  return {
    id: row.id as number,
    runId: row.run_id as string,
    type: row.type as string,
    message: (row.message as string | null) ?? null,
    data: parseJson(row.data_json as string | null),
    createdAt: row.created_at as number,
  };
}

function toDiff(row: Record<string, unknown>): WorkspaceDiff {
  return {
    runId: row.run_id as string,
    filesAdded: row.files_added as number,
    filesModified: row.files_modified as number,
    filesDeleted: row.files_deleted as number,
    files: JSON.parse(row.files_json as string) as DiffFile[],
    patch: (row.patch as string | null) ?? null,
    createdAt: row.created_at as number,
  };
}

function assertIn<T extends string>(value: string, allowed: readonly T[], what: string): T {
  if (!allowed.includes(value as T)) {
    throw new Error(`Invalid ${what} "${value}" (expected one of: ${allowed.join(", ")})`);
  }
  return value as T;
}

// ---------- store ----------

export interface OpenTraceStoreOptions {
  /** State directory; defaults to resolveTraceCageHome(). Ignored when dbPath is set. */
  home?: string;
  /** Explicit database file path, or ":memory:". */
  dbPath?: string;
  /** Applied to invocation args/response before persisting. Defaults to defaultRedactor. */
  redactor?: Redactor;
}

export class TraceStore {
  private readonly db: Database;
  private readonly redactor: Redactor;
  private readonly statements = new Map<string, Statement>();

  /** Prefer {@link openTraceStore}, which applies pragmas and migrations. */
  constructor(db: Database, redactor: Redactor = defaultRedactor) {
    this.db = db;
    this.redactor = redactor;
  }

  private stmt(sql: string): Statement {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  /**
   * runs.updated_at is strictly increasing: evaluated inside each write statement as
   * MAX(now, max(updated_at)+1), so writers in separate processes can't stamp the same
   * tick and get skipped by the `updated_at > cursor` poll in getChangesSince.
   */
  private static readonly NEXT_UPDATED_AT =
    "MAX(?, COALESCE((SELECT MAX(updated_at) FROM runs), 0) + 1)";

  createRun(input: CreateRunInput): Run {
    const now = Date.now();
    const id = input.id ?? crypto.randomUUID();
    this.stmt(
      `INSERT INTO runs (id, batch_id, agent, agent_version, scenario_name, prompt, status,
           started_at, updated_at, workspace_src)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ${TraceStore.NEXT_UPDATED_AT}, ?)`,
    ).run(
      id,
      input.batchId ?? null,
      input.agent,
      input.agentVersion ?? null,
      input.scenarioName,
      input.prompt,
      input.startedAt ?? now,
      now,
      input.workspaceSrc,
    );
    return this.getRun(id) as Run;
  }

  finishRun(id: string, input: FinishRunInput): Run {
    const status = assertIn(input.status, RUN_STATUSES, "run status") as Exclude<
      RunStatus,
      "running"
    >;
    if (input.errorClass !== undefined) {
      assertIn(input.errorClass, RUN_ERROR_CLASSES, "run error class");
    }
    const existing = this.getRun(id);
    if (!existing) throw new Error(`Run not found: ${id}`);
    this.stmt(
      `UPDATE runs SET status = ?, exit_code = ?, error_class = ?, error_message = ?,
           agent_version = ?, finished_at = ?, updated_at = ${TraceStore.NEXT_UPDATED_AT}
         WHERE id = ?`,
    ).run(
      status,
      input.exitCode ?? null,
      input.errorClass ?? null,
      input.errorMessage ?? null,
      input.agentVersion ?? existing.agentVersion,
      input.finishedAt ?? Date.now(),
      Date.now(),
      id,
    );
    return this.getRun(id) as Run;
  }

  getRun(id: string): Run | null {
    const row = this.stmt("SELECT * FROM runs WHERE id = ?").get(id);
    return row ? toRun(row as Record<string, unknown>) : null;
  }

  /**
   * SQLite's LIKE ignores case for ASCII only. Non-ASCII searches are matched here instead,
   * at the cost of reading every run's three searchable columns.
   */
  private searchRunIds(text: string): string[] {
    const needle = text.toLowerCase();
    const rows = this.stmt("SELECT id, scenario_name, agent FROM runs").all() as {
      id: string;
      scenario_name: string;
      agent: string;
    }[];
    return rows
      .filter(
        (row) =>
          row.id.toLowerCase().includes(needle) ||
          row.scenario_name.toLowerCase().includes(needle) ||
          row.agent.toLowerCase().includes(needle),
      )
      .map((row) => row.id);
  }

  private runsWhere(options: ListRunsOptions): { clause: string; params: (string | number)[] } {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (options.agent !== undefined) {
      where.push("agent = ?");
      params.push(options.agent);
    }
    if (options.status !== undefined) {
      assertIn(options.status, RUN_STATUSES, "run status");
      where.push("status = ?");
      params.push(options.status);
    }
    if (options.scenario !== undefined) {
      where.push("scenario_name = ?");
      params.push(options.scenario);
    }
    if (options.batchId !== undefined) {
      where.push("batch_id = ?");
      params.push(options.batchId);
    }
    const search = options.search?.trim();
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the whole ASCII range
    if (search && !/^[\x00-\x7f]*$/.test(search)) {
      where.push("id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(this.searchRunIds(search)));
    } else if (search) {
      const fields = ["id", "scenario_name", "agent"];
      where.push(`(${fields.map((f) => `${f} LIKE ? ESCAPE '\\'`).join(" OR ")})`);
      const pattern = escapeLike(search);
      params.push(pattern, pattern, pattern);
    }
    if (options.before !== undefined) {
      where.push("(started_at < ? OR (started_at = ? AND id <= ?))");
      params.push(options.before.startedAt, options.before.startedAt, options.before.id);
    }
    return {
      clause: where.length ? ` WHERE ${where.join(" AND ")}` : "",
      params,
    };
  }

  listRuns(options: ListRunsOptions = {}): Run[] {
    const { clause, params } = this.runsWhere(options);
    const sql = `SELECT * FROM runs${clause} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`;
    const rows = this.stmt(sql).all(...params, options.limit ?? 100, options.offset ?? 0);
    return (rows as Record<string, unknown>[]).map(toRun);
  }

  /** Runs matching filters, newest first, with the unpaginated total. */
  searchRuns(options: ListRunsOptions = {}): RunSearchResult {
    const { clause, params } = this.runsWhere(options);
    const { total } = this.stmt(`SELECT COUNT(*) AS total FROM runs${clause}`).get(...params) as {
      total: number;
    };
    if (total === 0) return { runs: [], total: 0 };
    const rows = this.stmt(
      `SELECT * FROM runs${clause} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).all(...params, options.limit ?? 50, options.offset ?? 0);
    return {
      runs: (rows as Record<string, unknown>[]).map(toRun),
      total,
    };
  }

  /** Most recent run of each agent across the whole history, alphabetical by agent. */
  listLatestRunsByAgent(): Run[] {
    const agents = this.stmt("SELECT DISTINCT agent FROM runs ORDER BY agent").all() as {
      agent: string;
    }[];
    const latestStmt = this.stmt(
      "SELECT * FROM runs WHERE agent = ? ORDER BY started_at DESC, id DESC LIMIT 1",
    );
    const out: Run[] = [];
    for (const { agent } of agents) {
      const row = latestStmt.get(agent);
      if (row) out.push(toRun(row as Record<string, unknown>));
    }
    return out;
  }

  /** Lightweight history-wide counts and latest agent runs without percentile scans. */
  getOverview(): HistoryOverview {
    const { n: runCount } = this.stmt("SELECT COUNT(*) AS n FROM runs").get() as { n: number };
    const servers = this.stmt(
      `SELECT server_name AS server, SUM(method = 'tools/call') AS calls,
              SUM(method = 'tools/call' AND status = 'error') AS errors
         FROM mcp_invocations GROUP BY server_name ORDER BY server_name`,
    ).all() as HistoryOverview["servers"];
    let toolCallCount = 0;
    for (const s of servers) toolCallCount += s.calls;
    return {
      runCount,
      toolCallCount,
      servers,
      agents: this.listLatestRunsByAgent(),
    };
  }

  recordInvocation(input: RecordInvocationInput): McpInvocation {
    const transport = assertIn(input.transport, MCP_TRANSPORTS, "MCP transport");
    if (input.status !== "ok" && input.status !== "error") {
      throw new Error(`Invalid invocation status "${input.status}" (expected ok|error)`);
    }
    if (input.errorClass !== undefined) {
      assertIn(input.errorClass, INVOCATION_ERROR_CLASSES, "invocation error class");
    }
    const ctx = { serverName: input.serverName, toolName: input.toolName ?? null };
    const args =
      input.args === undefined ? null : this.redactor(input.args, { ...ctx, field: "args" });
    const response =
      input.response === undefined
        ? null
        : this.redactor(input.response, { ...ctx, field: "response" });
    const id = this.stmt(
      `INSERT INTO mcp_invocations (run_id, server_name, transport, method, tool_name,
           args_json, response_json, latency_ms, status, error_class, error_message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.runId,
      input.serverName,
      transport,
      input.method,
      input.toolName ?? null,
      args === null ? null : JSON.stringify(args),
      response === null ? null : JSON.stringify(response),
      input.latencyMs,
      input.status,
      input.errorClass ?? null,
      input.errorMessage ?? null,
      input.createdAt ?? Date.now(),
    ).lastInsertRowid;
    // Bump the run's change cursor so getChangesSince emits run.updated with a fresh summary.
    this.touchRun(input.runId);
    return toInvocation(
      this.stmt("SELECT * FROM mcp_invocations WHERE id = ?").get(id) as Record<string, unknown>,
    );
  }

  private touchRun(runId: string): void {
    this.stmt(`UPDATE runs SET updated_at = ${TraceStore.NEXT_UPDATED_AT} WHERE id = ?`).run(
      Date.now(),
      runId,
    );
  }

  listInvocations(runId: string): McpInvocation[] {
    const rows = this.stmt(
      "SELECT * FROM mcp_invocations WHERE run_id = ? ORDER BY created_at, id",
    ).all(runId);
    return (rows as Record<string, unknown>[]).map(toInvocation);
  }

  /** Invocations across runs, newest first, with the unpaginated total. */
  searchInvocations(options: SearchInvocationsOptions = {}): {
    invocations: InvocationMatch[];
    total: number;
  } {
    const where: string[] = [];
    const params: string[] = [];
    const equals: [string, string | undefined][] = [
      ["i.method", options.method],
      ["i.status", options.status],
      ["i.server_name", options.server],
      ["i.tool_name", options.tool],
    ];
    for (const [column, value] of equals) {
      if (value === undefined) continue;
      where.push(`${column} = ?`);
      params.push(value);
    }
    const search = options.search?.trim();
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;

    if (search) {
      const fields = ["i.tool_name", "i.args_json", "i.response_json", "i.error_message"];
      where.push(`(${fields.map((f) => `${f} LIKE ? ESCAPE '\\'`).join(" OR ")})`);
      const pattern = escapeLike(search);
      params.push(...fields.map(() => pattern));

      // Single sequential table scan (NOT INDEXED avoids tens of thousands of random heap lookups
      // when SQLite otherwise drives through idx_mcp_invocations_method_created to check payloads).
      const matches = this.stmt(
        `SELECT i.id, i.created_at FROM mcp_invocations i NOT INDEXED WHERE ${where.join(" AND ")}`,
      ).values(...params) as [number, number][];
      const total = matches.length;
      if (total === 0) return { total: 0, invocations: [] };
      matches.sort((a, b) => b[1] - a[1] || b[0] - a[0]);
      const pageIds = matches.slice(offset, offset + limit).map((m) => m[0]);
      if (pageIds.length === 0) return { total, invocations: [] };
      const placeholders = pageIds.map(() => "?").join(",");
      const stmt = this.db.prepare(
        `SELECT i.*, r.agent, r.scenario_name
           FROM mcp_invocations i JOIN runs r ON r.id = i.run_id
          WHERE i.id IN (${placeholders})
          ORDER BY i.created_at DESC, i.id DESC`,
      );
      try {
        const rows = stmt.all(...pageIds) as Record<string, unknown>[];
        return {
          total,
          invocations: rows.map((row) => ({
            ...toInvocation(row),
            agent: row.agent as string,
            scenarioName: row.scenario_name as string,
          })),
        };
      } finally {
        stmt.finalize();
      }
    }

    const whereClause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    // COUNT(*) avoids joining `runs`: run_id is a NOT NULL FK and no filter reads `runs`.
    const { total } = this.stmt(
      `SELECT COUNT(*) AS total FROM mcp_invocations i ${whereClause}`,
    ).get(...params) as { total: number };
    if (total === 0) return { total: 0, invocations: [] };
    const rows = this.stmt(
      `SELECT i.*, r.agent, r.scenario_name
         FROM mcp_invocations i JOIN runs r ON r.id = i.run_id
         ${whereClause}
        ORDER BY i.created_at DESC, i.id DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset) as Record<string, unknown>[];
    return {
      total,
      invocations: rows.map((row) => ({
        ...toInvocation(row),
        agent: row.agent as string,
        scenarioName: row.scenario_name as string,
      })),
    };
  }

  /** Aggregates every run started at or after `since` (epoch ms); all runs by default. */
  getStats(options: { since?: number } = {}): TraceStats {
    const since = options.since ?? 0;
    const empty = () => ({ running: 0, success: 0, error: 0, no_mcp_called: 0 });
    const runs = empty();
    const days = new Map<string, Record<RunStatus, number>>();
    const counts = this.stmt(
      `SELECT date(started_at / 1000, 'unixepoch', 'localtime') AS day, status, COUNT(*) AS n
         FROM runs WHERE started_at >= ? GROUP BY day, status ORDER BY day`,
    ).all(since) as { day: string; status: RunStatus; n: number }[];
    for (const { day, status, n } of counts) {
      const entry = days.get(day) ?? empty();
      entry[status] += n;
      days.set(day, entry);
      runs[status] += n;
    }

    const dayList = [...days].map(([day, entry]) => ({ day, ...entry }));

    if (since <= 0) {
      // Unbounded history: use covering indexes directly so JSON payloads are never read.
      const servers = this.stmt(
        `SELECT server_name AS server, SUM(method = 'tools/call') AS calls,
                SUM(method = 'tools/call' AND status = 'error') AS errors
           FROM mcp_invocations GROUP BY server_name ORDER BY server_name`,
      ).all() as TraceStats["servers"];

      const overall = this.stmt(
        `SELECT COUNT(*) AS calls, COALESCE(SUM(status = 'error'), 0) AS errors,
                AVG(latency_ms) AS avgLatencyMs
           FROM mcp_invocations WHERE method = 'tools/call'`,
      ).get() as { calls: number; errors: number; avgLatencyMs: number | null };

      let overallP95: number | null = null;
      if (overall.calls > 0) {
        const descOffset = overall.calls - Math.ceil(0.95 * overall.calls);
        overallP95 =
          (
            this.stmt(
              `SELECT latency_ms FROM mcp_invocations
                WHERE method = 'tools/call' ORDER BY latency_ms DESC LIMIT 1 OFFSET ?`,
            ).get(descOffset) as { latency_ms: number } | null
          )?.latency_ms ?? null;
      }

      const rawTools = this.stmt(
        `SELECT server_name AS server, tool_name AS tool, COUNT(*) AS calls,
                COALESCE(SUM(status = 'error'), 0) AS errors, AVG(latency_ms) AS avgLatencyMs
           FROM mcp_invocations WHERE method = 'tools/call'
          GROUP BY server_name, tool_name`,
      ).all() as {
        server: string;
        tool: string | null;
        calls: number;
        errors: number;
        avgLatencyMs: number | null;
      }[];
      const toolP95Stmt = this.stmt(
        `SELECT latency_ms FROM mcp_invocations
          WHERE method = 'tools/call' AND server_name = ? AND tool_name IS ?
          ORDER BY latency_ms DESC LIMIT 1 OFFSET ?`,
      );
      const tools = rawTools
        .map((t) => {
          const descOffset = t.calls - Math.ceil(0.95 * t.calls);
          const p95 =
            (toolP95Stmt.get(t.server, t.tool, descOffset) as { latency_ms: number } | null)
              ?.latency_ms ?? null;
          return {
            server: t.server,
            tool: t.tool ?? "",
            calls: t.calls,
            errors: t.errors,
            avgLatencyMs: t.avgLatencyMs,
            p95LatencyMs: p95,
          };
        })
        .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));

      const rawAgents = this.stmt(
        `SELECT r.agent, COUNT(*) AS calls, COALESCE(SUM(i.status = 'error'), 0) AS errors,
                AVG(i.latency_ms) AS avgLatencyMs
           FROM runs r CROSS JOIN mcp_invocations i ON i.run_id = r.id
          WHERE i.method = 'tools/call'
          GROUP BY r.agent ORDER BY r.agent`,
      ).all() as {
        agent: string;
        calls: number;
        errors: number;
        avgLatencyMs: number | null;
      }[];
      const agentLatStmt = this.stmt(
        `SELECT i.latency_ms FROM runs r CROSS JOIN mcp_invocations i ON i.run_id = r.id
          WHERE r.agent = ? AND i.method = 'tools/call'`,
      );
      const agents = rawAgents.map((a) => {
        const vals = agentLatStmt.values(a.agent) as [number][];
        const latencies = new Float64Array(vals.length);
        for (let i = 0; i < vals.length; i++) latencies[i] = vals[i]?.[0] ?? 0;
        latencies.sort();
        return {
          agent: a.agent,
          calls: a.calls,
          errors: a.errors,
          avgLatencyMs: a.avgLatencyMs,
          p95LatencyMs: sortedP95(latencies),
        };
      });

      return {
        runs,
        calls: {
          calls: overall.calls,
          errors: overall.errors,
          avgLatencyMs: overall.avgLatencyMs,
          p95LatencyMs: overallP95,
        },
        tools,
        servers,
        agents,
        days: dayList,
      };
    }

    // Time-bounded range: drive from idx_runs_started_at into the covering invocation index.
    const servers = this.stmt(
      `SELECT i.server_name AS server, SUM(i.method = 'tools/call') AS calls,
              SUM(i.method = 'tools/call' AND i.status = 'error') AS errors
         FROM runs r CROSS JOIN mcp_invocations i ON i.run_id = r.id
        WHERE r.started_at >= ? GROUP BY i.server_name ORDER BY i.server_name`,
    ).all(since) as TraceStats["servers"];

    const rows = this.stmt(
      `SELECT i.server_name, i.tool_name, r.agent, i.status, i.latency_ms
         FROM runs r CROSS JOIN mcp_invocations i ON i.run_id = r.id
        WHERE r.started_at >= ? AND i.method = 'tools/call'`,
    ).values(since) as [string, string | null, string, string, number][];

    const allLatencies = new Float64Array(rows.length);
    let allErrors = 0;
    let allSum = 0;
    const byTool = new Map<
      string,
      { server: string; tool: string; errors: number; sum: number; ms: number[] }
    >();
    const byAgent = new Map<string, { errors: number; sum: number; ms: number[] }>();

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      const [server, rawTool, agent, status, ms] = row;
      const tool = rawTool ?? "";
      const isErr = status === "error" ? 1 : 0;
      allLatencies[i] = ms;
      allErrors += isErr;
      allSum += ms;

      const tk = `${server}\0${tool}`;
      let tb = byTool.get(tk);
      if (!tb) {
        tb = { server, tool, errors: 0, sum: 0, ms: [] };
        byTool.set(tk, tb);
      }
      tb.errors += isErr;
      tb.sum += ms;
      tb.ms.push(ms);

      let ab = byAgent.get(agent);
      if (!ab) {
        ab = { errors: 0, sum: 0, ms: [] };
        byAgent.set(agent, ab);
      }
      ab.errors += isErr;
      ab.sum += ms;
      ab.ms.push(ms);
    }

    allLatencies.sort();
    const tools = [...byTool.values()]
      .map((tb) => {
        tb.ms.sort((a, b) => a - b);
        const n = tb.ms.length;
        return {
          server: tb.server,
          tool: tb.tool,
          calls: n,
          errors: tb.errors,
          avgLatencyMs: n > 0 ? tb.sum / n : null,
          p95LatencyMs: sortedP95(tb.ms),
        };
      })
      .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));

    const agents = [...byAgent]
      .map(([agent, ab]) => {
        ab.ms.sort((a, b) => a - b);
        const n = ab.ms.length;
        return {
          agent,
          calls: n,
          errors: ab.errors,
          avgLatencyMs: n > 0 ? ab.sum / n : null,
          p95LatencyMs: sortedP95(ab.ms),
        };
      })
      .sort((a, b) => a.agent.localeCompare(b.agent));

    return {
      runs,
      calls: {
        calls: rows.length,
        errors: allErrors,
        avgLatencyMs: rows.length > 0 ? allSum / rows.length : null,
        p95LatencyMs: sortedP95(allLatencies),
      },
      tools,
      servers,
      agents,
      days: dayList,
    };
  }

  addEvent(input: AddEventInput): RunEvent {
    const id = this.stmt(
      "INSERT INTO run_events (run_id, type, message, data_json, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(
      input.runId,
      input.type,
      input.message ?? null,
      input.data === undefined ? null : JSON.stringify(input.data),
      Date.now(),
    ).lastInsertRowid;
    this.touchRun(input.runId);
    return toEvent(
      this.stmt("SELECT * FROM run_events WHERE id = ?").get(id) as Record<string, unknown>,
    );
  }

  listEvents(runId: string, options: { afterId?: number } = {}): RunEvent[] {
    const rows = this.stmt("SELECT * FROM run_events WHERE run_id = ? AND id > ? ORDER BY id").all(
      runId,
      options.afterId ?? 0,
    );
    return (rows as Record<string, unknown>[]).map(toEvent);
  }

  saveDiff(runId: string, input: { files: DiffFile[]; patch?: string }): WorkspaceDiff {
    const counts = { added: 0, modified: 0, deleted: 0 };
    for (const file of input.files) counts[file.status] += 1;
    this.stmt(
      `INSERT INTO workspace_diffs (run_id, files_added, files_modified, files_deleted, files_json, patch, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (run_id) DO UPDATE SET
           files_added = excluded.files_added,
           files_modified = excluded.files_modified,
           files_deleted = excluded.files_deleted,
           files_json = excluded.files_json,
           patch = excluded.patch,
           created_at = excluded.created_at`,
    ).run(
      runId,
      counts.added,
      counts.modified,
      counts.deleted,
      JSON.stringify(input.files),
      input.patch ?? null,
      Date.now(),
    );
    return this.getDiff(runId) as WorkspaceDiff;
  }

  getDiff(runId: string): WorkspaceDiff | null {
    const row = this.stmt("SELECT * FROM workspace_diffs WHERE run_id = ?").get(runId);
    return row ? toDiff(row as Record<string, unknown>) : null;
  }

  /** Batches (runs sharing a non-null batch_id), newest first. */
  listBatches(options: { limit?: number } = {}): BatchInfo[] {
    const rows = this.stmt(
      `SELECT batch_id, scenario_name, MIN(started_at) AS started_at,
              GROUP_CONCAT(agent) AS agents, COUNT(*) AS run_count,
              SUM(status = 'success') AS success,
              SUM(status = 'error') AS error,
              SUM(status = 'no_mcp_called') AS no_mcp_called,
              SUM(status = 'running') AS running
         FROM runs WHERE batch_id IS NOT NULL
         GROUP BY batch_id ORDER BY started_at DESC LIMIT ?`,
    ).all(options.limit ?? 50) as Record<string, unknown>[];
    return rows.map((row) => ({
      batchId: row.batch_id as string,
      scenarioName: row.scenario_name as string,
      startedAt: row.started_at as number,
      agents: String(row.agents).split(","),
      runCount: row.run_count as number,
      statusCounts: {
        success: row.success as number,
        error: row.error as number,
        no_mcp_called: row.no_mcp_called as number,
        running: row.running as number,
      },
    }));
  }

  /** All runs belonging to one batch, newest first. */
  getBatch(batchId: string): Run[] {
    return this.listRuns({ batchId });
  }

  getRunSummary(runId: string): RunSummary {
    const run = this.getRun(runId);
    const rows = this.stmt(
      "SELECT tool_name, latency_ms, status FROM mcp_invocations WHERE run_id = ? ORDER BY latency_ms",
    ).all(runId) as SummaryRow[];
    return buildRunSummary(run, rows);
  }

  /** Batched summaries for a list of runs using the covering stats index (avoids N+1 queries). */
  getRunSummaries(runs: readonly Run[]): Map<string, RunSummary> {
    const out = new Map<string, RunSummary>();
    if (runs.length === 0) return out;
    const byRun = new Map<string, SummaryRow[]>();
    const chunkSize = 500;
    for (let i = 0; i < runs.length; i += chunkSize) {
      const slice = runs.slice(i, i + chunkSize);
      const placeholders = slice.map(() => "?").join(",");
      const stmt = this.db.prepare(
        `SELECT run_id, tool_name, latency_ms, status
           FROM mcp_invocations
          WHERE run_id IN (${placeholders})
          ORDER BY run_id, latency_ms`,
      );
      try {
        const rows = stmt.all(...slice.map((r) => r.id)) as (SummaryRow & { run_id: string })[];
        for (const row of rows) {
          let list = byRun.get(row.run_id);
          if (!list) {
            list = [];
            byRun.set(row.run_id, list);
          }
          list.push(row);
        }
      } finally {
        stmt.finalize();
      }
    }
    for (const run of runs) {
      out.set(run.id, buildRunSummary(run, byRun.get(run.id) ?? []));
    }
    return out;
  }

  /** Latest change-stream positions in O(1) via primary key and updated_at indexes. */
  getLatestCursor(): ChangeCursor {
    const runsUpdatedAt = (
      this.stmt("SELECT COALESCE(MAX(updated_at), 0) AS v FROM runs").get() as { v: number }
    ).v;
    const invocationId = (
      this.stmt("SELECT COALESCE(MAX(id), 0) AS v FROM mcp_invocations").get() as { v: number }
    ).v;
    const eventId = (
      this.stmt("SELECT COALESCE(MAX(id), 0) AS v FROM run_events").get() as { v: number }
    ).v;
    return { runsUpdatedAt, invocationId, eventId };
  }

  getChangesSince(cursor: ChangeCursor): Changes {
    const limit = 1000;
    const runs = (
      this.stmt("SELECT * FROM runs WHERE updated_at > ? ORDER BY updated_at, id LIMIT ?").all(
        cursor.runsUpdatedAt,
        limit,
      ) as Record<string, unknown>[]
    ).map(toRun);
    const invocations = (
      this.stmt("SELECT * FROM mcp_invocations WHERE id > ? ORDER BY id LIMIT ?").all(
        cursor.invocationId,
        limit,
      ) as Record<string, unknown>[]
    ).map(toInvocation);
    const events = (
      this.stmt("SELECT * FROM run_events WHERE id > ? ORDER BY id LIMIT ?").all(
        cursor.eventId,
        limit,
      ) as Record<string, unknown>[]
    ).map(toEvent);
    const next: ChangeCursor = {
      runsUpdatedAt: cursor.runsUpdatedAt,
      invocationId: cursor.invocationId,
      eventId: cursor.eventId,
    };
    for (const r of runs) next.runsUpdatedAt = Math.max(next.runsUpdatedAt, r.updatedAt);
    if (invocations.length > 0)
      next.invocationId = invocations[invocations.length - 1]?.id ?? next.invocationId;
    if (events.length > 0) next.eventId = events[events.length - 1]?.id ?? next.eventId;
    return { runs, invocations, events, cursor: next };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const stmt of this.statements.values()) stmt.finalize();
    this.statements.clear();
    this.db.close();
  }

  private closed = false;
}

function readUserVersion(db: Database): number {
  const query = db.query("PRAGMA user_version");
  try {
    return (query.get() as { user_version: number }).user_version;
  } finally {
    query.finalize();
  }
}

/** Open (or create) the trace store, applying pragmas and pending migrations. */
export function openTraceStore(options: OpenTraceStoreOptions = {}): TraceStore {
  let dbPath = options.dbPath;
  if (dbPath === undefined) {
    const home = options.home ?? resolveTraceCageHome();
    mkdirSync(home, { recursive: true });
    dbPath = join(home, "tracecage.db");
  } else if (dbPath !== ":memory:") {
    mkdirSync(join(dbPath, ".."), { recursive: true });
  }

  const db = new Database(dbPath);
  try {
    // Configure busy_timeout before WAL or DDL so concurrent openers wait instead of failing.
    db.run("PRAGMA busy_timeout = 5000");
    if (dbPath !== ":memory:") {
      db.run("PRAGMA journal_mode = WAL");
    }
    db.run("PRAGMA foreign_keys = ON");

    const latestVersion = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;
    if (readUserVersion(db) < latestVersion) {
      // Acquire the write lock up front (BEGIN IMMEDIATE) and re-read user_version inside the
      // transaction so concurrent openers never race on schema migrations.
      const migrate = db.transaction(() => {
        const currentVersion = readUserVersion(db);
        for (const migration of MIGRATIONS) {
          if (migration.version <= currentVersion) continue;
          db.run(migration.sql);
          db.run(`PRAGMA user_version = ${migration.version}`);
        }
      });
      migrate.immediate();
    }
  } catch (err) {
    db.close();
    throw err;
  }

  return new TraceStore(db, options.redactor ?? defaultRedactor);
}
