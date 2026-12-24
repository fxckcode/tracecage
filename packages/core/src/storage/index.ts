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
  /** Recorded MCP protocol requests, including handshake and discovery methods. */
  protocolRequestCount: number;
  /** Transport and JSON-RPC protocol failures; tool-level `isError` results are not protocol errors. */
  protocolErrorCount: number;
  /** Protocol requests whose failure happened before a valid tool response (any method). */
  transportErrorCount: number;
  /** JSON-RPC error responses (any method). */
  jsonRpcErrorCount: number;
  /** `tools/call` requests, whether they succeeded or failed. */
  toolCallCount: number;
  /** Tool calls whose result was a tool-level failure (`isError`, error class `tool`). */
  failedToolCallCount: number;
  toolsInvoked: string[];
  /** Mean latency over `tools/call` only; null when no tool was called. */
  avgToolLatencyMs: number | null;
  /** P95 latency over `tools/call` only; null when no tool was called. */
  p95ToolLatencyMs: number | null;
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

export interface ListRunsOptions {
  agent?: string;
  status?: RunStatus;
  scenario?: string;
  batchId?: string;
  /** Case-insensitive text matched against the run ID, scenario and agent. */
  search?: string;
  /** Only runs started at or before this time (epoch ms), so later pages hold still. */
  until?: number;
  limit?: number;
  offset?: number;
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

export interface InvocationSummaryInput {
  method: string;
  toolName?: string | null;
  latencyMs: number;
  errorClass?: InvocationErrorClass | null;
}

/**
 * Shared run/batch comparison contract: protocol requests are counted separately
 * from tool calls, and latency statistics cover `tools/call` only.
 */
export function summarizeInvocations(
  invocations: InvocationSummaryInput[],
  durationMs: number | null = null,
): RunSummary {
  const calls = invocations.filter((i) => i.method === "tools/call");
  const latencies = calls.map((i) => i.latencyMs).sort((a, b) => a - b);
  const n = latencies.length;
  const transportErrorCount = invocations.filter((i) => i.errorClass === "transport").length;
  const jsonRpcErrorCount = invocations.filter((i) => i.errorClass === "json_rpc").length;
  return {
    protocolRequestCount: invocations.length,
    protocolErrorCount: transportErrorCount + jsonRpcErrorCount,
    transportErrorCount,
    jsonRpcErrorCount,
    toolCallCount: calls.length,
    failedToolCallCount: calls.filter((i) => i.errorClass === "tool").length,
    toolsInvoked: [
      ...new Set(calls.map((i) => i.toolName).filter((tool): tool is string => tool != null)),
    ],
    avgToolLatencyMs: n > 0 ? latencies.reduce((sum, ms) => sum + ms, 0) / n : null,
    p95ToolLatencyMs: n > 0 ? (latencies[Math.ceil(0.95 * n) - 1] ?? null) : null,
    durationMs,
  };
}

/** Whole-history counts, without the latency percentiles of {@link TraceStats}. */
export interface TraceTotals {
  runs: number;
  /** `tools/call` requests. */
  calls: number;
  servers: TraceStats["servers"];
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

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "init",
    sql: `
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
    `,
  },
  {
    version: 2,
    name: "history-indexes",
    // Run and call pages in display order, and a covering index so that aggregates never read
    // the stored payloads. IF NOT EXISTS: two processes may open an old database at once.
    sql: `
      CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs (started_at, id);
      CREATE INDEX IF NOT EXISTS idx_mcp_invocations_created_at ON mcp_invocations (created_at);
      CREATE INDEX IF NOT EXISTS idx_mcp_invocations_method
        ON mcp_invocations (method, created_at);
      CREATE INDEX IF NOT EXISTS idx_mcp_invocations_stats
        ON mcp_invocations (run_id, method, server_name, tool_name, status, latency_ms);
    `,
  },
];

// ---------- queries ----------

/**
 * SQLite's LIKE ignores case for ASCII only. Other searches are matched here instead, at the
 * cost of reading every run's three searchable columns.
 */
function searchRunIds(db: Database, text: string): string[] {
  const needle = text.toLowerCase();
  const rows = db.query("SELECT id, scenario_name, agent FROM runs").all();
  return (rows as Record<string, string>[])
    .filter((row) => Object.values(row).some((value) => value.toLowerCase().includes(needle)))
    .map((row) => row.id as string);
}

/** A LIKE pattern matching `text` literally; pair it with `ESCAPE '\\'`. */
function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, "\\$&")}%`;
}

function runFilter(
  db: Database,
  options: ListRunsOptions,
): { where: string; params: (string | number)[] } {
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
  if (options.until !== undefined) {
    where.push("started_at <= ?");
    params.push(options.until);
  }
  const search = options.search?.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the whole ASCII range
  if (search && !/^[\x00-\x7f]*$/.test(search)) {
    where.push("id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(searchRunIds(db, search)));
  } else if (search) {
    const fields = ["id", "scenario_name", "agent"];
    where.push(`(${fields.map((f) => `${f} LIKE ? ESCAPE '\\'`).join(" OR ")})`);
    params.push(...fields.map(() => containsPattern(search)));
  }
  return { where: where.length ? ` WHERE ${where.join(" AND ")}` : "", params };
}

// ---------- row mapping ----------

interface CallRow {
  server: string;
  tool: string | null;
  agent: string;
  status: string;
  ms: number;
}

/** `rows` must be sorted by latency; the percentile matches {@link TraceStore.getRunSummary}. */
function latencyStats(rows: CallRow[]): LatencyStats {
  const n = rows.length;
  return {
    calls: n,
    errors: rows.filter((r) => r.status === "error").length,
    avgLatencyMs: n > 0 ? rows.reduce((sum, r) => sum + r.ms, 0) / n : null,
    p95LatencyMs: rows[Math.ceil(0.95 * n) - 1]?.ms ?? null,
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
   * Deletes one run and every row owned by it. Child tables are deleted explicitly so the
   * operation is complete even if a caller constructed the store without foreign keys.
   */
  deleteRun(id: string): boolean {
    if (!this.getRun(id)) return false;
    this.db.transaction(() => {
      this.stmt("DELETE FROM mcp_invocations WHERE run_id = ?").run(id);
      this.stmt("DELETE FROM run_events WHERE run_id = ?").run(id);
      this.stmt("DELETE FROM workspace_diffs WHERE run_id = ?").run(id);
      this.stmt("DELETE FROM runs WHERE id = ?").run(id);
    })();
    return true;
  }

  listRuns(options: ListRunsOptions = {}): Run[] {
    const { where, params } = runFilter(this.db, options);
    const sql = `SELECT * FROM runs${where} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`;
    const rows = this.stmt(sql).all(...params, options.limit ?? 100, options.offset ?? 0);
    return (rows as Record<string, unknown>[]).map(toRun);
  }

  /** How many runs match, ignoring `limit` and `offset`. */
  countRuns(options: ListRunsOptions = {}): number {
    const { where, params } = runFilter(this.db, options);
    const row = this.stmt(`SELECT COUNT(*) AS total FROM runs${where}`).get(...params);
    return (row as { total: number }).total;
  }

  /** The most recently started run of each agent, ordered by agent. */
  latestRunsByAgent(): Run[] {
    const rows = this.stmt(
      `SELECT * FROM runs WHERE id IN (
         SELECT id FROM (SELECT id, ROW_NUMBER() OVER
           (PARTITION BY agent ORDER BY started_at DESC, id DESC) AS position FROM runs)
          WHERE position = 1)
        ORDER BY agent`,
    ).all();
    return (rows as Record<string, unknown>[]).map(toRun);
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
    if (search) {
      const fields = ["i.tool_name", "i.args_json", "i.response_json", "i.error_message"];
      where.push(`(${fields.map((f) => `${f} LIKE ? ESCAPE '\\'`).join(" OR ")})`);
      params.push(...fields.map(() => containsPattern(search)));
    }
    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const from = `FROM mcp_invocations i JOIN runs r ON r.id = i.run_id ${filter}`;
    // Every invocation has its run (foreign key), so counting does not need the join.
    const { total } = this.stmt(`SELECT COUNT(*) AS total FROM mcp_invocations i ${filter}`).get(
      ...params,
    ) as { total: number };
    const rows = this.stmt(
      `SELECT i.*, r.agent, r.scenario_name ${from}
        ORDER BY i.created_at DESC, i.id DESC LIMIT ? OFFSET ?`,
    ).all(...params, options.limit ?? 50, options.offset ?? 0) as Record<string, unknown>[];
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
    // Use the same local timezone as JavaScript; SQLite's localtime can use a
    // different system timezone, notably on Windows or when TZ is configured.
    const rows = this.stmt(
      "SELECT started_at, status FROM runs WHERE started_at >= ? ORDER BY started_at",
    ).all(since) as { started_at: number; status: RunStatus }[];
    for (const { started_at, status } of rows) {
      const date = new Date(started_at);
      const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
      const entry = days.get(day) ?? empty();
      entry[status]++;
      days.set(day, entry);
      runs[status]++;
    }

    // Servers come from every method: one that was only listed is still in use.
    const servers = this.stmt(
      `SELECT i.server_name AS server, SUM(i.method = 'tools/call') AS calls,
              SUM(i.method = 'tools/call' AND i.status = 'error') AS errors
         FROM runs r CROSS JOIN mcp_invocations i ON i.run_id = r.id
        WHERE r.started_at >= ? GROUP BY i.server_name ORDER BY i.server_name`,
    ).all(since) as TraceStats["servers"];

    const calls = this.stmt(
      `SELECT i.server_name AS server, i.tool_name AS tool, r.agent, i.status, i.latency_ms AS ms
         FROM runs r CROSS JOIN mcp_invocations i ON i.run_id = r.id
        WHERE r.started_at >= ? AND i.method = 'tools/call' ORDER BY i.latency_ms`,
    ).all(since) as CallRow[];
    const byTool = Map.groupBy(calls, (c) => JSON.stringify([c.server, c.tool]));
    const byAgent = Map.groupBy(calls, (c) => c.agent);
    return {
      runs,
      calls: latencyStats(calls),
      tools: [...byTool.values()]
        .map((rows) => ({
          server: rows[0]?.server ?? "",
          tool: rows[0]?.tool ?? "",
          ...latencyStats(rows),
        }))
        .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool)),
      servers,
      agents: [...byAgent]
        .map(([agent, rows]) => ({ agent, ...latencyStats(rows) }))
        .sort((a, b) => a.agent.localeCompare(b.agent)),
      days: [...days].map(([day, entry]) => ({ day, ...entry })),
    };
  }

  getTotals(): TraceTotals {
    const { runs } = this.stmt("SELECT COUNT(*) AS runs FROM runs").get() as { runs: number };
    // No join: without a date range the runs table adds nothing.
    const servers = this.stmt(
      `SELECT server_name AS server, SUM(method = 'tools/call') AS calls,
              SUM(method = 'tools/call' AND status = 'error') AS errors
         FROM mcp_invocations GROUP BY server_name ORDER BY server_name`,
    ).all() as TraceStats["servers"];
    return { runs, calls: servers.reduce((sum, s) => sum + s.calls, 0), servers };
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
    this.touchRun(runId);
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
    const durationMs =
      run?.finishedAt !== null && run?.finishedAt !== undefined && run
        ? run.finishedAt - run.startedAt
        : null;
    return summarizeInvocations(this.listInvocations(runId), durationMs);
  }

  /** A cursor past everything stored, for readers that only want what comes next. */
  latestCursor(): ChangeCursor {
    return this.stmt(
      `SELECT COALESCE((SELECT MAX(updated_at) FROM runs), 0) AS runsUpdatedAt,
              COALESCE((SELECT MAX(id) FROM mcp_invocations), 0) AS invocationId,
              COALESCE((SELECT MAX(id) FROM run_events), 0) AS eventId`,
    ).get() as ChangeCursor;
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
    // Set the timeout before WAL or DDL, so that concurrent openers wait instead of failing.
    db.run("PRAGMA busy_timeout = 5000");
    if (dbPath !== ":memory:") {
      db.run("PRAGMA journal_mode = WAL");
    }
    db.run("PRAGMA foreign_keys = ON");

    const latestVersion = MIGRATIONS.at(-1)?.version ?? 0;
    if (readUserVersion(db) < latestVersion) {
      // Take the write lock up front and re-read the version, so openers never migrate twice.
      db.transaction(() => {
        const currentVersion = readUserVersion(db);
        for (const migration of MIGRATIONS) {
          if (migration.version <= currentVersion) continue;
          db.run(migration.sql);
          db.run(`PRAGMA user_version = ${migration.version}`);
        }
      }).immediate();
    }
  } catch (error) {
    db.close();
    throw error;
  }

  return new TraceStore(db, options.redactor ?? defaultRedactor);
}
