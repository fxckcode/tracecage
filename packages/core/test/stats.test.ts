import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type RecordInvocationInput, type TraceStore, openTraceStore } from "@tracecage/core";

let store: TraceStore;
beforeEach(() => {
  store = openTraceStore({ dbPath: ":memory:" });
});
afterEach(() => store.close());

const RUN = { scenarioName: "s", prompt: "p", workspaceSrc: "/w" };

function call(runId: string, over: Partial<RecordInvocationInput> = {}) {
  return store.recordInvocation({
    runId,
    serverName: "a",
    transport: "stdio",
    method: "tools/call",
    toolName: "echo",
    latencyMs: 10,
    status: "ok",
    ...over,
  });
}

describe("searchInvocations", () => {
  test("returns newest first with the run's agent, a total and pages", () => {
    const run = store.createRun({ ...RUN, agent: "claude" });
    for (const createdAt of [100, 300, 200]) call(run.id, { createdAt });
    const page = store.searchInvocations({ limit: 2 });
    expect(page.total).toBe(3);
    expect(page.invocations.map((i) => i.createdAt)).toEqual([300, 200]);
    expect(page.invocations[0]).toMatchObject({ agent: "claude", scenarioName: "s" });
    expect(
      store.searchInvocations({ limit: 2, offset: 2 }).invocations.map((i) => i.createdAt),
    ).toEqual([100]);
  });

  test("combines filters", () => {
    const run = store.createRun({ ...RUN, agent: "claude" });
    call(run.id);
    call(run.id, { serverName: "b" });
    call(run.id, { serverName: "b", status: "error", errorClass: "tool" });
    call(run.id, { serverName: "b", method: "tools/list", toolName: undefined });
    expect(store.searchInvocations({ server: "b" }).total).toBe(3);
    expect(store.searchInvocations({ server: "b", method: "tools/call" }).total).toBe(2);
    expect(store.searchInvocations({ server: "b", tool: "echo", status: "ok" }).total).toBe(1);
  });

  test("searches payloads and treats wildcards as text", () => {
    const run = store.createRun({ ...RUN, agent: "claude" });
    call(run.id, { args: { text: "100% done" } });
    call(run.id, { args: { text: "100 done" }, response: { ok: "a_b" } });
    expect(store.searchInvocations({ search: "100%" }).total).toBe(1);
    expect(store.searchInvocations({ search: "A_B" }).total).toBe(1);
    expect(store.searchInvocations({ search: "' OR 1=1 --" }).total).toBe(0);
    expect(store.searchInvocations({ search: "  " }).total).toBe(2);
  });
});

describe("getStats", () => {
  test("is empty but well formed without runs", () => {
    expect(store.getStats()).toEqual({
      runs: { running: 0, success: 0, error: 0, no_mcp_called: 0 },
      calls: { calls: 0, errors: 0, avgLatencyMs: null, p95LatencyMs: null },
      tools: [],
      servers: [],
      agents: [],
      days: [],
    });
  });

  test("separates equal tool names by server and ignores handshakes in latency", () => {
    const claude = store.createRun({ ...RUN, agent: "claude", startedAt: 1000 });
    const codex = store.createRun({ ...RUN, agent: "codex", startedAt: 5000 });
    call(claude.id, { method: "initialize", toolName: undefined, latencyMs: 9000 });
    call(claude.id, { serverName: "idle", method: "tools/list", toolName: undefined });
    call(claude.id, { latencyMs: 10 });
    call(codex.id, { latencyMs: 30 });
    call(codex.id, { serverName: "b", latencyMs: 80, status: "error", errorClass: "transport" });
    store.finishRun(codex.id, { status: "success" });

    const stats = store.getStats();
    expect(stats.runs).toMatchObject({ running: 1, success: 1 });
    expect(stats.calls).toEqual({ calls: 3, errors: 1, avgLatencyMs: 40, p95LatencyMs: 80 });
    expect(stats.tools.map((t) => [t.server, t.tool, t.calls, t.avgLatencyMs])).toEqual([
      ["a", "echo", 2, 20],
      ["b", "echo", 1, 80],
    ]);
    expect(stats.servers).toEqual([
      { server: "a", calls: 2, errors: 0 },
      { server: "b", calls: 1, errors: 1 },
      { server: "idle", calls: 0, errors: 0 },
    ]);
    expect(stats.agents.map((a) => [a.agent, a.calls])).toEqual([
      ["claude", 1],
      ["codex", 2],
    ]);
    expect(store.getStats({ since: 5000 }).calls.calls).toBe(2);
  });

  test("groups runs by local calendar day", () => {
    const at = (day: number, hour: number) => new Date(2026, 4, day, hour).getTime();
    store.createRun({ ...RUN, agent: "claude", startedAt: at(4, 0) });
    store.createRun({ ...RUN, agent: "claude", startedAt: at(4, 23) });
    store.createRun({ ...RUN, agent: "claude", startedAt: at(6, 1) });
    expect(store.getStats().days.map((d) => [d.day, d.running])).toEqual([
      ["2026-05-04", 2],
      ["2026-05-06", 1],
    ]);
  });
});
