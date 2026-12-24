import { describe, expect, test } from "bun:test";
import type { Run, StoredInvocation } from "@tracecage/core";
import { statusBadge } from "../src/ui/lib/badges.js";
import { splitUnifiedDiff } from "../src/ui/lib/diff.js";
import { applySseEvent, emptyUiState, latencyBarWidth } from "../src/ui/lib/state.js";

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
        summary: { invocationCount: 2 } as never,
      },
    });
    expect(state.runs).toHaveLength(2);
    expect(state.runs.find((r) => r.id === "old")?.status).toBe("success");
    expect(state.summaries.old?.invocationCount).toBe(2);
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
