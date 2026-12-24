import { describe, expect, test } from "bun:test";
import type { Run, StoredInvocation } from "@tracecage/core";
import { statusBadge } from "../src/ui/lib/badges.js";
import { buildComparisonMatrix } from "../src/ui/lib/compare.js";
import { splitUnifiedDiff } from "../src/ui/lib/diff.js";
import {
  applySseEvent,
  emptyUiState,
  formatStarted,
  latencyBarWidth,
} from "../src/ui/lib/state.js";

function run(partial: Partial<Run>): Run {
  return {
    id: "r1",
    batchId: null,
    agent: "claude",
    agentVersion: null,
    scenarioName: "s",
    prompt: "p",
    status: "running",
    errorClass: null,
    errorMessage: null,
    startedAt: 100,
    finishedAt: null,
    updatedAt: 100,
    exitCode: null,
    workspaceSrc: "/w",
    ...partial,
  };
}

describe("statusBadge", () => {
  test("maps every status and error class", () => {
    expect(statusBadge(run({ status: "success" }))).toEqual({
      label: "Success",
      tone: "success",
    });
    expect(statusBadge(run({ status: "no_mcp_called" }))).toEqual({
      label: "No MCP Called",
      tone: "warn",
    });
    expect(statusBadge(run({ status: "running" }))).toEqual({
      label: "Running",
      tone: "running",
    });
    expect(statusBadge(run({ status: "error" }))).toEqual({ label: "Error", tone: "error" });
    expect(statusBadge(run({ status: "error", errorClass: "json_rpc" })).label).toBe(
      "Error · JSON-RPC",
    );
    expect(statusBadge(run({ status: "error", errorClass: "container" })).label).toBe(
      "Error · container",
    );
  });
});

function invocation(id: number, runId = "r1"): StoredInvocation {
  return {
    id,
    runId,
    serverName: "s",
    transport: "stdio",
    method: "m",
    toolName: null,
    args: null,
    response: null,
    latencyMs: 1,
    status: "ok",
    errorClass: null,
    errorMessage: null,
    createdAt: id,
  };
}

describe("applySseEvent", () => {
  test("upserts runs newest-first and stores summary", () => {
    let state = emptyUiState;
    state = applySseEvent(state, {
      event: "run.updated",
      data: { run: run({ id: "old", startedAt: 1 }), summary: null as never },
    });
    state = applySseEvent(state, {
      event: "run.updated",
      data: { run: run({ id: "new", startedAt: 2 }), summary: null as never },
    });
    expect(state.runs.map((r) => r.id)).toEqual(["new", "old"]);

    state = applySseEvent(state, {
      event: "run.updated",
      data: {
        run: run({ id: "old", status: "success", updatedAt: 3 }),
        summary: { toolCallCount: 2 } as never,
      },
    });
    expect(state.runs).toHaveLength(2);
    expect(state.runs.find((r) => r.id === "old")?.status).toBe("success");
    expect(state.summaries.old?.toolCallCount).toBe(2);
  });

  test("appends and dedupes invocations and events per run", () => {
    let state = emptyUiState;
    for (const inv of [invocation(1), invocation(1), invocation(2)]) {
      state = applySseEvent(state, { event: "invocation.created", data: inv });
    }
    expect(state.invocations.r1).toHaveLength(2);

    state = applySseEvent(state, {
      event: "run_event.created",
      data: { id: 9, runId: "r1", type: "stdout", message: "x", data: null, createdAt: 1 },
    });
    state = applySseEvent(state, {
      event: "run_event.created",
      data: { id: 9, runId: "r1", type: "stdout", message: "x", data: null, createdAt: 1 },
    });
    expect(state.events.r1).toHaveLength(1);
  });
});

describe("splitUnifiedDiff", () => {
  const patch = [
    "diff --git a/a.txt b/a.txt",
    "index 000..111 100644",
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "diff --git a/b.txt b/b.txt",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/b.txt",
    "+hello",
  ].join("\n");

  test("splits per file and takes +++ path", () => {
    const sections = splitUnifiedDiff(patch);
    expect(sections.map((s) => s.path)).toEqual(["a.txt", "b.txt"]);
    expect(sections[1]?.body).toContain("+hello");
    expect(splitUnifiedDiff("")).toEqual([]);
    expect(splitUnifiedDiff("no diff header")).toEqual([]);
  });
});

describe("latencyBarWidth", () => {
  test("scales relative to max with a floor", () => {
    expect(latencyBarWidth(100, 100)).toBe(100);
    expect(latencyBarWidth(50, 100)).toBe(50);
    expect(latencyBarWidth(1, 100)).toBe(2); // min 2% so it stays visible
    expect(latencyBarWidth(0, 0)).toBe(0);
    expect(latencyBarWidth(200, 100)).toBe(100); // clamped
  });
});

describe("buildComparisonMatrix", () => {
  const entry = (over: {
    agent: string;
    status?: "success" | "error" | "no_mcp_called" | "running";
    errorClass?: string | null;
    requests?: number;
    protocolErrors?: number;
    calls?: number;
    failed?: number;
    tools?: string[];
    avg?: number | null;
    p95?: number | null;
    exit?: number | null;
    diff?: { filesAdded: number; filesModified: number; filesDeleted: number } | null;
    startedAt?: number;
  }) => ({
    run: {
      id: `r-${over.agent}`,
      batchId: "b",
      agent: over.agent,
      agentVersion: null,
      scenarioName: "s",
      prompt: "p",
      status: over.status ?? "success",
      errorClass: (over.errorClass ?? null) as never,
      errorMessage: null,
      startedAt: over.startedAt ?? 1000,
      finishedAt: 2000,
      updatedAt: 2000,
      exitCode: over.exit === undefined ? 0 : over.exit,
      workspaceSrc: "/w",
    },
    summary: {
      protocolRequestCount: over.requests ?? over.calls ?? 0,
      protocolErrorCount: over.protocolErrors ?? 0,
      transportErrorCount: 0,
      jsonRpcErrorCount: 0,
      toolCallCount: over.calls ?? 0,
      failedToolCallCount: over.failed ?? 0,
      toolsInvoked: over.tools ?? [],
      avgToolLatencyMs: over.avg ?? null,
      p95ToolLatencyMs: over.p95 ?? null,
      durationMs: 1000,
    },
    diff: over.diff ?? null,
  });

  test("produces one cell per agent per row with status badges and metrics", () => {
    // Passed newest-first (as the API returns); matrix must reorder by launch order.
    const entries = [
      entry({ agent: "opencode", status: "no_mcp_called", requests: 2, startedAt: 3000 }),
      entry({
        agent: "codex",
        status: "error",
        errorClass: "tool",
        calls: 1,
        tools: ["fail_tool"],
        avg: 50,
        p95: 50,
        exit: 1,
        startedAt: 2000,
      }),
      entry({
        agent: "claude",
        requests: 4,
        calls: 2,
        failed: 1,
        tools: ["echo"],
        avg: 10,
        p95: 15,
        diff: { filesAdded: 1, filesModified: 0, filesDeleted: 0 },
        startedAt: 1000,
      }),
    ];
    const rows = buildComparisonMatrix(entries);
    const labels = rows.map((r) => r.label);
    expect(labels).toEqual([
      "Status",
      "MCP requests",
      "Protocol errors",
      "Tool calls",
      "Failed tool calls",
      "Tools",
      "Avg tool latency",
      "P95 tool latency",
      "Duration",
      "Diff",
      "Exit code",
    ]);
    for (const row of rows) expect(row.cells).toHaveLength(3);
    const status = rows[0];
    expect(status?.cells.map((c) => c.text)).toEqual(["Success", "Error · tool", "No MCP Called"]);
    expect(status?.cells[1]?.badge).toBe("error");
    expect(rows[1]?.cells.map((c) => c.text)).toEqual(["4", "1", "2"]);
    expect(rows[2]?.cells.map((c) => c.text)).toEqual(["0", "0", "0"]);
    expect(rows[3]?.cells.map((c) => c.text)).toEqual(["2", "1", "0"]);
    expect(rows[4]?.cells.map((c) => c.text)).toEqual(["1", "0", "0"]);
    expect(rows[9]?.cells.map((c) => c.text)).toEqual(["+1 ~0 -0", "—", "—"]);
    expect(rows[10]?.cells.map((c) => c.text)).toEqual(["0", "1", "0"]);
  });

  test("highlights best and worst latency", () => {
    const rows = buildComparisonMatrix([
      entry({ agent: "a", avg: 10, p95: 10 }),
      entry({ agent: "b", avg: 30, p95: 30 }),
      entry({ agent: "c", avg: 20, p95: 20 }),
    ]);
    const avg = rows.find((r) => r.label === "Avg tool latency");
    expect(avg?.cells.map((c) => c.tone)).toEqual(["best", "worst", undefined]);
  });
});

describe("formatStarted", () => {
  test("adds the date only when it is not today", () => {
    const now = new Date(2026, 4, 6, 12);
    const today = new Date(2026, 4, 6, 9);
    const before = new Date(2026, 4, 5, 9);
    expect(formatStarted(today.getTime(), now)).toBe(today.toLocaleTimeString());
    expect(formatStarted(before.getTime(), now)).toMatch(/5.*, .*9.*00/);
  });
});
