import { describe, expect, test } from "bun:test";
import type { Run, StoredInvocation } from "@tracecage/core";
import { callsHref, parseHash, runHref } from "../src/ui/hooks.js";
import { ACTIVITY_ROWS, buildActivity } from "../src/ui/lib/activity.js";
import { filterRuns, latestRunByAgent, mergeRunPage } from "../src/ui/lib/runs.js";
import {
  RUN_SPAN_ID,
  buildTrace,
  defaultSpanId,
  flattenTrace,
  listedTools,
  matchingCall,
  payloadFields,
  payloadPreview,
  spanOffset,
  traceStats,
} from "../src/ui/lib/trace.js";

const run: Run = {
  id: "claude-1-abcdef",
  batchId: null,
  agent: "claude",
  agentVersion: null,
  scenarioName: "smoke",
  prompt: "p",
  status: "success",
  errorClass: null,
  errorMessage: null,
  startedAt: 1000,
  finishedAt: 2000,
  updatedAt: 2000,
  exitCode: 0,
  workspaceSrc: "/w",
};

/** `end` is when the gateway stored the response, as in the database. */
function inv(id: number, over: Partial<StoredInvocation> & { end: number }): StoredInvocation {
  const { end, ...rest } = over;
  return {
    id,
    runId: run.id,
    serverName: "stdio",
    transport: "stdio",
    method: "tools/call",
    toolName: "echo",
    args: null,
    response: null,
    latencyMs: 100,
    status: "ok",
    errorClass: null,
    errorMessage: null,
    createdAt: end,
    ...rest,
  };
}

const requests = [
  inv(1, { method: "initialize", toolName: null, end: 1200 }),
  inv(2, { method: "tools/list", toolName: null, end: 1300 }),
  inv(3, { serverName: "http", end: 1500 }),
  inv(4, { status: "error", errorClass: "tool", toolName: "fail_tool", end: 1700 }),
];

describe("buildTrace", () => {
  test("groups requests under their server and orders them by start", () => {
    const rows = flattenTrace(buildTrace(run, [...requests].reverse()));
    expect(rows.map((r) => [r.depth, r.span.label])).toEqual([
      [0, "smoke"],
      [1, "stdio"],
      [2, "initialize"],
      [2, "tools/list"],
      [2, "fail_tool"],
      [1, "http"],
      [2, "echo"],
    ]);
  });

  test("grouping by time keeps the global order", () => {
    const root = buildTrace(run, requests, { groupBy: "time" });
    expect(root.children.map((s) => s.label)).toEqual([
      "initialize",
      "tools/list",
      "echo",
      "fail_tool",
    ]);
  });

  test("filters without moving the remaining bars", () => {
    const all = buildTrace(run, requests, { groupBy: "time" });
    const errors = buildTrace(run, requests, { groupBy: "time", filter: "errors" });
    expect(errors.children.map((s) => s.id)).toEqual(["inv-4"]);
    const [failed] = errors.children;
    const same = all.children.find((s) => s.id === "inv-4");
    if (!failed || !same) throw new Error("missing span");
    expect(spanOffset(failed, errors)).toEqual(spanOffset(same, all));
    expect(buildTrace(run, requests, { filter: "calls" }).children).toHaveLength(2);
  });

  test("a finished request is placed by its start, not by when it was stored", () => {
    const root = buildTrace(run, [inv(1, { latencyMs: 250, end: 1500 })], { groupBy: "time" });
    const [span] = root.children;
    if (!span) throw new Error("missing span");
    expect(spanOffset(span, root)).toEqual({ left: 25, width: 25 });
  });

  test("a running run extends to now", () => {
    const root = buildTrace({ ...run, status: "running", finishedAt: null }, [], { now: 5000 });
    expect(root.end).toBe(5000);
    expect(flattenTrace(root)).toHaveLength(1);
  });

  test("collapsed spans hide their descendants", () => {
    const rows = flattenTrace(buildTrace(run, requests), new Set(["server-stdio"]));
    expect(rows.map((r) => r.span.label)).toEqual(["smoke", "stdio", "http", "echo"]);
  });
});

describe("defaultSpanId", () => {
  test("prefers the first failure, then the first tool call, then the run", () => {
    expect(defaultSpanId(requests)).toBe("inv-4");
    expect(defaultSpanId(requests.slice(0, 3))).toBe("inv-3");
    expect(defaultSpanId(requests.slice(0, 2))).toBe(RUN_SPAN_ID);
  });
});

describe("traceStats", () => {
  test("counts tool calls only and does not add overlapping time twice", () => {
    const stats = traceStats([
      inv(1, { method: "initialize", toolName: null, latencyMs: 900, end: 1950 }),
      inv(2, { latencyMs: 100, end: 1500 }),
      inv(3, { latencyMs: 300, end: 2050, status: "error" }),
    ]);
    expect(stats).toEqual({ toolCalls: 2, errors: 1, mcpMs: 1000, p95ToolMs: 300 });
  });

  test("handles a run without requests", () => {
    expect(traceStats([])).toEqual({ toolCalls: 0, errors: 0, mcpMs: 0, p95ToolMs: null });
  });
});

describe("payloads", () => {
  test("flattens nested values and keeps empty containers", () => {
    expect(payloadFields({ content: [{ type: "text", text: "hi" }], meta: {}, n: null })).toEqual([
      { path: "content.0.type", value: "text" },
      { path: "content.0.text", value: "hi" },
      { path: "meta", value: "{}" },
      { path: "n", value: "null" },
    ]);
    expect(payloadFields("[truncated]")).toEqual([{ path: "value", value: "[truncated]" }]);
  });

  test("reads tools/list responses and rejects any other shape", () => {
    expect(
      listedTools({ tools: [{ name: "echo", description: "Echo" }, { name: "x" }, null] }),
    ).toEqual([
      { name: "echo", description: "Echo" },
      { name: "x", description: "" },
    ]);
    expect(listedTools("[truncated]")).toBeNull();
    expect(listedTools(null)).toBeNull();
  });
});

describe("runs", () => {
  const other = { ...run, id: "codex-2-123456", agent: "codex", status: "error" as const };

  test("filters by agent, status and text", () => {
    const runs = [run, other];
    expect(filterRuns(runs, { agent: "codex" })).toEqual([other]);
    expect(filterRuns(runs, { status: "success" })).toEqual([run]);
    expect(filterRuns(runs, { search: " ABCDEF " })).toEqual([run]);
    expect(filterRuns(runs, {})).toEqual(runs);
  });

  test("keeps the latest state of the latest run per agent", () => {
    const newer = { ...run, id: "claude-3-999999", startedAt: 3000, status: "running" as const };
    const finished = { ...newer, status: "success" as const, updatedAt: 4000 };
    expect(latestRunByAgent([newer, run, other, finished])).toEqual([finished, other]);
  });

  test("mergeRunPage applies live updates on page 0 without overflowing page size", () => {
    const summary = {
      invocationCount: 1,
      errorCount: 0,
      toolsInvoked: ["echo"],
      avgLatencyMs: 10,
      p95LatencyMs: 10,
      durationMs: 100,
    };
    const r3 = { ...run, id: "r3", startedAt: 3000, updatedAt: 3000 };
    const r2 = { ...run, id: "r2", startedAt: 2000, updatedAt: 2000 };
    const liveNew = {
      ...run,
      id: "r4",
      startedAt: 4000,
      updatedAt: 4000,
      status: "running" as const,
    };
    const liveAncient = { ...run, id: "r0", startedAt: 500, updatedAt: 5000 };

    const merged = mergeRunPage({
      page: 0,
      pageSize: 2,
      serverRuns: [
        { run: r3, summary },
        { run: r2, summary },
      ],
      serverTotal: 5,
      liveRuns: [liveNew, liveAncient],
      liveSummaries: { r4: { ...summary, invocationCount: 3 } },
      query: {},
      anchor: null,
    });
    expect(merged.runs.map((r) => r.id)).toEqual(["r4", "r3"]);
    expect(merged.total).toBe(6);
    expect(merged.summaries.r4?.invocationCount).toBe(3);
    expect(merged.newerLiveCount).toBe(0);

    // Updating an existing page-0 run so it no longer matches the active status filter drops it.
    const r3Running = { ...r3, status: "running" as const };
    const r3Done = { ...r3, status: "success" as const, updatedAt: 4000 };
    const filtered = mergeRunPage({
      page: 0,
      pageSize: 2,
      serverRuns: [{ run: r3Running, summary }],
      serverTotal: 1,
      liveRuns: [r3Done],
      liveSummaries: {},
      query: { status: "running" },
      anchor: null,
    });
    expect(filtered.runs).toEqual([]);
    expect(filtered.total).toBe(0);
  });

  test("mergeRunPage does not shift later pages when new live runs arrive", () => {
    const summary = {
      invocationCount: 1,
      errorCount: 0,
      toolsInvoked: ["echo"],
      avgLatencyMs: 10,
      p95LatencyMs: 10,
      durationMs: 100,
    };
    const r2 = { ...run, id: "r2", startedAt: 2000, updatedAt: 2000, status: "running" as const };
    const r1 = { ...run, id: "r1", startedAt: 1000, updatedAt: 1000 };
    const r2Done = { ...r2, status: "success" as const, updatedAt: 5000 };
    const liveNew = { ...run, id: "r5", startedAt: 5000, updatedAt: 5000 };

    const merged = mergeRunPage({
      page: 1,
      pageSize: 2,
      serverRuns: [
        { run: r2, summary },
        { run: r1, summary },
      ],
      serverTotal: 4,
      liveRuns: [liveNew, r2Done],
      liveSummaries: { r2: { ...summary, invocationCount: 7 } },
      query: {},
      anchor: { startedAt: 4000, id: "r4" },
    });
    // Exact same page rows in place; r5 does not shift page 2.
    expect(merged.runs.map((r) => r.id)).toEqual(["r2", "r1"]);
    expect(merged.runs[0]?.status).toBe("success");
    expect(merged.summaries.r2?.invocationCount).toBe(7);
    expect(merged.total).toBe(4);
    expect(merged.newerLiveCount).toBe(1);
  });
});

describe("routes", () => {
  test("round-trips a span link and reads the agent filter", () => {
    expect(parseHash(runHref("a/b", "server-x y"))).toEqual({
      name: "run",
      id: "a/b",
      span: "server-x y",
    });
    expect(parseHash("#/runs/abc")).toEqual({ name: "run", id: "abc" });
    expect(parseHash("#/?agent=codex")).toEqual({ name: "runs", agent: "codex" });
    expect(parseHash("#/")).toEqual({ name: "runs" });
    expect(parseHash("#/batches/b1")).toEqual({ name: "batch", id: "b1" });
  });
});

describe("calls", () => {
  test("round-trips server and tool filters", () => {
    expect(parseHash(callsHref({ server: "a b", tool: "x/y" }))).toEqual({
      name: "calls",
      server: "a b",
      tool: "x/y",
    });
    expect(parseHash(callsHref())).toEqual({ name: "calls" });
  });

  test("previews text results and single arguments without their key", () => {
    expect(payloadPreview({ content: [{ type: "text", text: "hi" }] })).toBe("hi");
    expect(payloadPreview({ ms: 250 })).toBe("250");
    expect(payloadPreview({ a: 1, b: 2 })).toBe('{"a":1,"b":2}');
    expect(payloadPreview({ content: [] })).toBe('{"content":[]}');
    expect(payloadPreview(null)).toBe("—");
    expect(payloadPreview("x".repeat(9), 4)).toBe("xxxx…");
  });

  test("pairs repeated calls to the same tool by position", () => {
    const own = [inv(1, { end: 1100 }), inv(2, { end: 1300 })];
    const peers = [
      inv(12, { end: 1900 }),
      inv(11, { end: 1200 }),
      inv(13, { toolName: "x", end: 1 }),
    ];
    const [first, second] = own;
    if (!first || !second) throw new Error("missing call");
    expect(matchingCall(first, own, peers)?.id).toBe(11);
    expect(matchingCall(second, own, peers)?.id).toBe(12);
    expect(matchingCall(second, own, peers.slice(1))).toBeNull();
  });
});

describe("buildActivity", () => {
  const now = new Date(2026, 2, 2, 12);
  const counts = { running: 0, success: 0, error: 0, no_mcp_called: 0 };

  test("fills missing days up to today", () => {
    const { days, runsPerRow } = buildActivity(
      [{ day: "2026-03-01", ...counts, success: 3 }],
      3,
      now,
    );
    expect(days.map((d) => [d.day, d.total])).toEqual([
      ["2026-02-28", 0],
      ["2026-03-01", 3],
      ["2026-03-02", 0],
    ]);
    expect(runsPerRow).toBe(1);
  });

  test("scales busy days to fit and keeps a lone failure visible", () => {
    const { days, runsPerRow } = buildActivity(
      [{ day: "2026-03-02", ...counts, success: 100, error: 1 }],
      1,
      now,
    );
    expect(runsPerRow).toBeGreaterThan(1);
    const rows = days[0]?.rows;
    expect(rows?.error).toBe(1);
    expect((rows?.success ?? 0) + 1).toBeLessThanOrEqual(ACTIVITY_ROWS);
  });
});
