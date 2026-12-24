import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Run,
  type RunSummary,
  type StoredInvocation,
  type StoredWorkspaceDiff,
  type TraceStore,
  openTraceStore,
  summarizeInvocations,
} from "@tracecage/core";
import { renderToStaticMarkup } from "react-dom/server";
import { createApp } from "../src/server/app.js";
import { EventHub } from "../src/server/event-hub.js";
import type {
  BatchEntry,
  BatchResponse,
  DiffResponse,
  InvocationsResponse,
} from "../src/shared/api-types.js";
import { BatchDetailView } from "../src/ui/Batches.js";
import { SameCallView } from "../src/ui/SameCall.js";
import {
  BatchComparisonController,
  type ComparisonApi,
  SameCallController,
} from "../src/ui/lib/comparison-live.js";
import { type LiveEvent, type UiState, applySseEvent, emptyUiState } from "../src/ui/lib/state.js";

function makeRun(over: Partial<Run> & { id: string; agent: string }): Run {
  return {
    batchId: "batch-1",
    agentVersion: null,
    scenarioName: "seq-scenario",
    prompt: "call echo",
    status: "running",
    errorClass: null,
    errorMessage: null,
    startedAt: 1000,
    finishedAt: null,
    updatedAt: 1000,
    exitCode: null,
    workspaceSrc: "/w",
    ...over,
  };
}

function makeInv(
  id: number,
  runId: string,
  over: Partial<StoredInvocation> = {},
): StoredInvocation {
  return {
    id,
    runId,
    serverName: "ref-stdio",
    transport: "stdio",
    method: "tools/call",
    toolName: "echo",
    args: { text: "hi" },
    response: { content: [{ type: "text", text: "hi" }] },
    latencyMs: 15,
    status: "ok",
    errorClass: null,
    errorMessage: null,
    createdAt: 1000 + id * 10,
    ...over,
  };
}

function makeDiff(runId: string, path: string, line: string): StoredWorkspaceDiff {
  return {
    runId,
    filesAdded: 1,
    filesModified: 0,
    filesDeleted: 0,
    files: [{ path, status: "added" }],
    patch: `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`,
    createdAt: 2000,
  };
}

function entryFor(
  run: Run,
  invocations: StoredInvocation[],
  diff: StoredWorkspaceDiff | null,
): BatchEntry {
  const durationMs = run.finishedAt !== null ? run.finishedAt - run.startedAt : null;
  const summary: RunSummary = summarizeInvocations(invocations, durationMs);
  return {
    run,
    summary,
    diff: diff
      ? {
          filesAdded: diff.filesAdded,
          filesModified: diff.filesModified,
          filesDeleted: diff.filesDeleted,
        }
      : null,
  };
}

interface StagedBackend {
  entries: BatchEntry[];
  invocations: Record<string, StoredInvocation[]>;
  diffs: Record<string, StoredWorkspaceDiff | null>;
  failBatch?: string | null;
  failInvocations?: Record<string, string | null>;
  failDiffs?: Record<string, string | null>;
  counts: {
    getBatch: number;
    listInvocations: Record<string, number>;
    getDiff: Record<string, number>;
  };
}

function makeStagedApi(backend: StagedBackend): ComparisonApi {
  return {
    async getBatch(id: string): Promise<BatchResponse> {
      backend.counts.getBatch += 1;
      if (backend.failBatch) throw new Error(backend.failBatch);
      return {
        batchId: id,
        scenarioName: backend.entries[0]?.run.scenarioName ?? "seq-scenario",
        entries: structuredClone(backend.entries),
      };
    },
    async listInvocations(runId: string): Promise<InvocationsResponse> {
      backend.counts.listInvocations[runId] = (backend.counts.listInvocations[runId] ?? 0) + 1;
      const err = backend.failInvocations?.[runId];
      if (err) throw new Error(err);
      return { invocations: structuredClone(backend.invocations[runId] ?? []) };
    },
    async getDiff(runId: string): Promise<DiffResponse> {
      backend.counts.getDiff[runId] = (backend.counts.getDiff[runId] ?? 0) + 1;
      const err = backend.failDiffs?.[runId];
      if (err) throw new Error(err);
      return { diff: structuredClone(backend.diffs[runId] ?? null) };
    },
  };
}

describe("sequential batch live refresh", () => {
  test("updates BatchDetail and Inspector across two sequential agents and matches fresh load", async () => {
    const claudeRunning = makeRun({
      id: "r-claude",
      agent: "claude",
      startedAt: 1000,
      updatedAt: 1000,
    });
    const claudeInv = makeInv(1, "r-claude", { latencyMs: 12, createdAt: 1200 });
    const claudeDiff = makeDiff("r-claude", "claude.txt", "from claude");
    const claudeDone = makeRun({
      id: "r-claude",
      agent: "claude",
      status: "success",
      exitCode: 0,
      startedAt: 1000,
      finishedAt: 1500,
      updatedAt: 1500,
    });

    const codexRunning = makeRun({
      id: "r-codex",
      agent: "codex",
      startedAt: 2000,
      updatedAt: 2000,
    });
    const codexInv = makeInv(2, "r-codex", { latencyMs: 28, createdAt: 2200 });
    const codexDiff = makeDiff("r-codex", "codex.txt", "from codex");
    const codexDone = makeRun({
      id: "r-codex",
      agent: "codex",
      status: "success",
      exitCode: 0,
      startedAt: 2000,
      finishedAt: 2600,
      updatedAt: 2600,
    });

    // Stage 1: only claude is running.
    const backend: StagedBackend = {
      entries: [entryFor(claudeRunning, [], null)],
      invocations: { "r-claude": [] },
      diffs: { "r-claude": null },
      counts: { getBatch: 0, listInvocations: {}, getDiff: {} },
    };
    const api = makeStagedApi(backend);
    let live: UiState = emptyUiState;

    const controller = new BatchComparisonController("batch-1", api, () => {});
    controller.sync(live);
    await controller.whenIdle();

    let snap = controller.getSnapshot(live);
    expect(snap.entries?.map((e) => e.run.agent)).toEqual(["claude"]);
    expect(snap.leftEntry?.run.id).toBe("r-claude");
    expect(snap.rightEntry).toBeUndefined();
    expect(snap.leftInspector?.diff.data).toBeNull();

    // Stage 2: claude finishes with an invocation and diff.
    const claudeDoneEntry = entryFor(claudeDone, [claudeInv], claudeDiff);
    backend.entries = [claudeDoneEntry];
    backend.invocations["r-claude"] = [claudeInv];
    backend.diffs["r-claude"] = claudeDiff;
    live = applySseEvent(live, { event: "invocation.created", data: claudeInv });
    live = applySseEvent(live, {
      event: "run.updated",
      data: { run: claudeDone, summary: claudeDoneEntry.summary },
    });
    controller.sync(live);
    await controller.whenIdle();

    snap = controller.getSnapshot(live);
    expect(snap.entries?.[0]?.diff).toEqual({ filesAdded: 1, filesModified: 0, filesDeleted: 0 });
    expect(snap.leftInspector?.diff.data?.files[0]?.path).toBe("claude.txt");
    expect(snap.leftInspector?.invocations.data.map((i) => i.id)).toEqual([1]);

    // Stage 3: codex starts sequentially.
    const codexRunningEntry = entryFor(codexRunning, [], null);
    backend.entries = [claudeDoneEntry, codexRunningEntry];
    backend.invocations["r-codex"] = [];
    backend.diffs["r-codex"] = null;
    live = applySseEvent(live, {
      event: "run.updated",
      data: { run: codexRunning, summary: codexRunningEntry.summary },
    });
    controller.sync(live);
    await controller.whenIdle();

    snap = controller.getSnapshot(live);
    expect(snap.entries?.map((e) => e.run.agent)).toEqual(["claude", "codex"]);
    expect(snap.leftEntry?.run.id).toBe("r-claude");
    expect(snap.rightEntry?.run.id).toBe("r-codex");

    // Stage 4: codex finishes with its invocation and diff.
    const codexDoneEntry = entryFor(codexDone, [codexInv], codexDiff);
    backend.entries = [claudeDoneEntry, codexDoneEntry];
    backend.invocations["r-codex"] = [codexInv];
    backend.diffs["r-codex"] = codexDiff;
    live = applySseEvent(live, { event: "invocation.created", data: codexInv });
    live = applySseEvent(live, {
      event: "run.updated",
      data: { run: codexDone, summary: codexDoneEntry.summary },
    });
    controller.sync(live);
    await controller.whenIdle();

    const stagedView = controller.getSnapshot(live);
    const stagedHtml = renderToStaticMarkup(
      <BatchDetailView
        batchId="batch-1"
        state={stagedView}
        onSelectLeft={() => {}}
        onSelectRight={() => {}}
      />,
    );

    // Fresh load from the exact final backend state.
    const freshController = new BatchComparisonController(
      "batch-1",
      makeStagedApi(backend),
      () => {},
    );
    freshController.sync(emptyUiState);
    await freshController.whenIdle();
    const freshView = freshController.getSnapshot(emptyUiState);
    const freshHtml = renderToStaticMarkup(
      <BatchDetailView
        batchId="batch-1"
        state={freshView}
        onSelectLeft={() => {}}
        onSelectRight={() => {}}
      />,
    );

    expect(stagedHtml).toBe(freshHtml);
    expect(stagedHtml).toContain("claude.txt");
    expect(stagedHtml).toContain("codex.txt");
    expect(stagedHtml).toContain("+1 ~0 -0");

    controller.dispose();
    freshController.dispose();
  });

  test("keeps selected agents stable when later or earlier members arrive", async () => {
    const claude = makeRun({
      id: "r-claude",
      agent: "claude",
      status: "success",
      startedAt: 2000,
      finishedAt: 2100,
      updatedAt: 2100,
    });
    const codex = makeRun({
      id: "r-codex",
      agent: "codex",
      status: "success",
      startedAt: 3000,
      finishedAt: 3100,
      updatedAt: 3100,
    });
    const opencode = makeRun({
      id: "r-opencode",
      agent: "opencode",
      status: "running",
      startedAt: 4000,
      updatedAt: 4000,
    });
    const earlier = makeRun({
      id: "r-agy",
      agent: "agy",
      status: "success",
      startedAt: 1000,
      finishedAt: 1100,
      updatedAt: 1100,
    });

    const backend: StagedBackend = {
      entries: [entryFor(claude, [], null), entryFor(codex, [], null)],
      invocations: {},
      diffs: {},
      counts: { getBatch: 0, listInvocations: {}, getDiff: {} },
    };
    let live: UiState = emptyUiState;
    const controller = new BatchComparisonController("batch-1", makeStagedApi(backend), () => {});
    controller.sync(live);
    await controller.whenIdle();

    // User swaps left to codex (and right becomes claude).
    controller.setLeft("r-codex", live);
    await controller.whenIdle();
    expect(controller.getSnapshot(live).leftEntry?.run.id).toBe("r-codex");
    expect(controller.getSnapshot(live).rightEntry?.run.id).toBe("r-claude");

    // Third agent arrives later, and another arrives with an earlier startedAt.
    backend.entries = [
      entryFor(earlier, [], null),
      entryFor(claude, [], null),
      entryFor(codex, [], null),
      entryFor(opencode, [], null),
    ];
    live = applySseEvent(live, {
      event: "run.updated",
      data: { run: opencode, summary: entryFor(opencode, [], null).summary },
    });
    live = applySseEvent(live, {
      event: "run.updated",
      data: { run: earlier, summary: entryFor(earlier, [], null).summary },
    });
    controller.sync(live);
    await controller.whenIdle();

    const snap = controller.getSnapshot(live);
    expect(snap.leftEntry?.run.id).toBe("r-codex");
    expect(snap.rightEntry?.run.id).toBe("r-claude");
    controller.dispose();
  });

  test("SameCall shows later sequential peer when it starts and matches final call vs fresh load", async () => {
    const claudeInv = makeInv(1, "r-claude", { latencyMs: 14, createdAt: 1200 });
    const claudeDone = makeRun({
      id: "r-claude",
      agent: "claude",
      status: "success",
      exitCode: 0,
      startedAt: 1000,
      finishedAt: 1500,
      updatedAt: 1500,
    });
    const codexRunning = makeRun({
      id: "r-codex",
      agent: "codex",
      startedAt: 2000,
      updatedAt: 2000,
    });
    const codexInv = makeInv(2, "r-codex", { latencyMs: 31, createdAt: 2300 });
    const codexDone = makeRun({
      id: "r-codex",
      agent: "codex",
      status: "success",
      exitCode: 0,
      startedAt: 2000,
      finishedAt: 2500,
      updatedAt: 2500,
    });

    const backend: StagedBackend = {
      entries: [entryFor(claudeDone, [claudeInv], null)],
      invocations: { "r-claude": [claudeInv] },
      diffs: {},
      counts: { getBatch: 0, listInvocations: {}, getDiff: {} },
    };
    let live: UiState = emptyUiState;

    const controller = new SameCallController(
      "batch-1",
      "r-claude",
      claudeInv,
      makeStagedApi(backend),
      () => {},
    );
    controller.sync(live);
    await controller.whenIdle();
    expect(controller.getSnapshot(live, [claudeInv]).peers).toHaveLength(0);

    // Codex starts running.
    const codexRunningEntry = entryFor(codexRunning, [], null);
    backend.entries = [entryFor(claudeDone, [claudeInv], null), codexRunningEntry];
    backend.invocations["r-codex"] = [];
    live = applySseEvent(live, {
      event: "run.updated",
      data: { run: codexRunning, summary: codexRunningEntry.summary },
    });
    controller.sync(live);
    await controller.whenIdle();

    let snap = controller.getSnapshot(live, [claudeInv]);
    expect(snap.peers).toHaveLength(1);
    expect(snap.peers[0]?.state).toEqual({ kind: "running" });

    // Codex makes the matching call and finishes.
    const codexDoneEntry = entryFor(codexDone, [codexInv], null);
    backend.entries = [entryFor(claudeDone, [claudeInv], null), codexDoneEntry];
    backend.invocations["r-codex"] = [codexInv];
    live = applySseEvent(live, { event: "invocation.created", data: codexInv });
    live = applySseEvent(live, {
      event: "run.updated",
      data: { run: codexDone, summary: codexDoneEntry.summary },
    });
    controller.sync(live);
    await controller.whenIdle();

    snap = controller.getSnapshot(live, [claudeInv]);
    const stagedHtml = renderToStaticMarkup(<SameCallView state={snap} />);

    // Fresh load on the final state.
    const fresh = new SameCallController(
      "batch-1",
      "r-claude",
      claudeInv,
      makeStagedApi(backend),
      () => {},
    );
    fresh.sync(emptyUiState);
    await fresh.whenIdle();
    const freshHtml = renderToStaticMarkup(
      <SameCallView state={fresh.getSnapshot(emptyUiState, [claudeInv])} />,
    );

    expect(stagedHtml).toBe(freshHtml);
    expect(stagedHtml).toContain("codex");
    expect(stagedHtml).toContain("31 ms");
    expect(stagedHtml).toContain("inv-2");

    controller.dispose();
    fresh.dispose();
  });

  test("reconciles missed sequential runs, diffs, and peer matches after SSE reconnect", async () => {
    const claudeRunning = makeRun({
      id: "r-claude",
      agent: "claude",
      startedAt: 1000,
      updatedAt: 1000,
    });
    const claudeInv = makeInv(1, "r-claude", { latencyMs: 10, createdAt: 1200 });
    const claudeDiff = makeDiff("r-claude", "one.txt", "1");
    const claudeDone = makeRun({
      id: "r-claude",
      agent: "claude",
      status: "success",
      exitCode: 0,
      startedAt: 1000,
      finishedAt: 1500,
      updatedAt: 1500,
    });
    const codexInv = makeInv(2, "r-codex", { latencyMs: 20, createdAt: 2200 });
    const codexDiff = makeDiff("r-codex", "two.txt", "2");
    const codexDone = makeRun({
      id: "r-codex",
      agent: "codex",
      status: "success",
      exitCode: 0,
      startedAt: 2000,
      finishedAt: 2500,
      updatedAt: 2500,
    });

    const backend: StagedBackend = {
      entries: [entryFor(claudeRunning, [], null)],
      invocations: { "r-claude": [] },
      diffs: { "r-claude": null },
      counts: { getBatch: 0, listInvocations: {}, getDiff: {} },
    };
    const api = makeStagedApi(backend);
    let live: UiState = applySseEvent(emptyUiState, {
      event: "ready",
      data: { cursor: { runsUpdatedAt: 1000, invocationId: 0, eventId: 0 } },
    });

    const batchCtrl = new BatchComparisonController("batch-1", api, () => {});
    const sameCtrl = new SameCallController("batch-1", "r-claude", claudeInv, api, () => {});
    batchCtrl.sync(live);
    sameCtrl.sync(live);
    await Promise.all([batchCtrl.whenIdle(), sameCtrl.whenIdle()]);

    // While disconnected, both agents finish; zero SSE data events arrive.
    backend.entries = [
      entryFor(claudeDone, [claudeInv], claudeDiff),
      entryFor(codexDone, [codexInv], codexDiff),
    ];
    backend.invocations = { "r-claude": [claudeInv], "r-codex": [codexInv] };
    backend.diffs = { "r-claude": claudeDiff, "r-codex": codexDiff };

    // SSE reconnects (second ready event).
    live = applySseEvent(live, {
      event: "ready",
      data: { cursor: { runsUpdatedAt: 2500, invocationId: 2, eventId: 0 } },
    });
    batchCtrl.sync(live);
    sameCtrl.sync(live);
    await Promise.all([batchCtrl.whenIdle(), sameCtrl.whenIdle()]);

    const freshBatch = new BatchComparisonController("batch-1", makeStagedApi(backend), () => {});
    freshBatch.sync(emptyUiState);
    await freshBatch.whenIdle();
    expect(
      renderToStaticMarkup(
        <BatchDetailView
          batchId="batch-1"
          state={batchCtrl.getSnapshot(live)}
          onSelectLeft={() => {}}
          onSelectRight={() => {}}
        />,
      ),
    ).toBe(
      renderToStaticMarkup(
        <BatchDetailView
          batchId="batch-1"
          state={freshBatch.getSnapshot(emptyUiState)}
          onSelectLeft={() => {}}
          onSelectRight={() => {}}
        />,
      ),
    );

    const freshSame = new SameCallController(
      "batch-1",
      "r-claude",
      claudeInv,
      makeStagedApi(backend),
      () => {},
    );
    freshSame.sync(emptyUiState);
    await freshSame.whenIdle();
    expect(
      renderToStaticMarkup(<SameCallView state={sameCtrl.getSnapshot(live, [claudeInv])} />),
    ).toBe(
      renderToStaticMarkup(
        <SameCallView state={freshSame.getSnapshot(emptyUiState, [claudeInv])} />,
      ),
    );

    batchCtrl.dispose();
    sameCtrl.dispose();
    freshBatch.dispose();
    freshSame.dispose();
  });

  test("deduplicates repeated live events without issuing extra fetches or duplicate rows", async () => {
    const claudeInv = makeInv(1, "r-claude", { latencyMs: 11, createdAt: 1100 });
    const claudeDone = makeRun({
      id: "r-claude",
      agent: "claude",
      status: "success",
      exitCode: 0,
      startedAt: 1000,
      finishedAt: 1500,
      updatedAt: 1500,
    });
    const entry = entryFor(claudeDone, [claudeInv], null);
    const backend: StagedBackend = {
      entries: [entry],
      invocations: { "r-claude": [claudeInv] },
      diffs: { "r-claude": null },
      counts: { getBatch: 0, listInvocations: {}, getDiff: {} },
    };

    const controller = new BatchComparisonController("batch-1", makeStagedApi(backend), () => {});
    let live: UiState = emptyUiState;
    controller.sync(live);
    await controller.whenIdle();

    const runEvent: LiveEvent = {
      event: "run.updated",
      data: { run: claudeDone, summary: entry.summary },
    };
    const invEvent: LiveEvent = { event: "invocation.created", data: claudeInv };

    live = applySseEvent(live, runEvent);
    live = applySseEvent(live, invEvent);
    controller.sync(live);
    await controller.whenIdle();

    const afterFirst = {
      getBatch: backend.counts.getBatch,
      listInv: backend.counts.listInvocations["r-claude"],
      getDiff: backend.counts.getDiff["r-claude"],
    };

    // Deliver the exact same events three more times plus a stale older update.
    for (let i = 0; i < 3; i++) {
      live = applySseEvent(live, runEvent);
      live = applySseEvent(live, invEvent);
      live = applySseEvent(live, {
        event: "run.updated",
        data: {
          run: { ...claudeDone, status: "running", finishedAt: null, updatedAt: 1200 },
          summary: entry.summary,
        },
      });
      controller.sync(live);
    }
    await controller.whenIdle();

    expect(backend.counts.getBatch).toBe(afterFirst.getBatch);
    expect(backend.counts.listInvocations["r-claude"]).toBe(afterFirst.listInv);
    expect(backend.counts.getDiff["r-claude"]).toBe(afterFirst.getDiff);
    const snap = controller.getSnapshot(live);
    expect(snap.entries).toHaveLength(1);
    expect(snap.entries?.[0]?.run.status).toBe("success");
    expect(snap.leftInspector?.invocations.data).toHaveLength(1);
    controller.dispose();
  });

  test("never shows a fetch failure as a missing call or empty diff, and recovers on reconnect", async () => {
    const claudeInv = makeInv(1, "r-claude", { latencyMs: 12, createdAt: 1200 });
    const claudeDiff = makeDiff("r-claude", "ok.txt", "ok");
    const claudeDone = makeRun({
      id: "r-claude",
      agent: "claude",
      status: "success",
      exitCode: 0,
      startedAt: 1000,
      finishedAt: 1500,
      updatedAt: 1500,
    });
    const codexInv = makeInv(2, "r-codex", { latencyMs: 22, createdAt: 2200 });
    const codexDone = makeRun({
      id: "r-codex",
      agent: "codex",
      status: "success",
      exitCode: 0,
      startedAt: 2000,
      finishedAt: 2500,
      updatedAt: 2500,
    });

    const codexDiff = makeDiff("r-codex", "codex.txt", "ok");
    const backend: StagedBackend = {
      entries: [
        entryFor(claudeDone, [claudeInv], claudeDiff),
        entryFor(codexDone, [codexInv], codexDiff),
      ],
      invocations: { "r-claude": [claudeInv], "r-codex": [codexInv] },
      diffs: { "r-claude": claudeDiff, "r-codex": codexDiff },
      failInvocations: { "r-claude": "invocations 503", "r-codex": "peer invocations 503" },
      failDiffs: { "r-claude": "diff 503" },
      counts: { getBatch: 0, listInvocations: {}, getDiff: {} },
    };
    const api = makeStagedApi(backend);
    let live: UiState = applySseEvent(emptyUiState, {
      event: "ready",
      data: { cursor: { runsUpdatedAt: 2500, invocationId: 2, eventId: 0 } },
    });

    const batchCtrl = new BatchComparisonController("batch-1", api, () => {});
    const sameCtrl = new SameCallController("batch-1", "r-claude", claudeInv, api, () => {});
    batchCtrl.sync(live);
    sameCtrl.sync(live);
    await Promise.all([batchCtrl.whenIdle(), sameCtrl.whenIdle()]);

    const batchHtml = renderToStaticMarkup(
      <BatchDetailView
        batchId="batch-1"
        state={batchCtrl.getSnapshot(live)}
        onSelectLeft={() => {}}
        onSelectRight={() => {}}
      />,
    );
    expect(batchHtml).toContain("diff 503");
    expect(batchHtml).toContain("invocations 503");
    expect(batchHtml).not.toContain("No workspace diff recorded for this run.");
    expect(batchHtml).not.toContain("No MCP requests recorded.");

    const sameHtml = renderToStaticMarkup(
      <SameCallView state={sameCtrl.getSnapshot(live, [claudeInv])} />,
    );
    expect(sameHtml).toContain("Could not load calls");
    expect(sameHtml).not.toContain("Did not make this call");

    // Batch fetch failure on SameCall also renders an alert rather than silently vanishing.
    const failingSame = new SameCallController(
      "batch-1",
      "r-claude",
      claudeInv,
      makeStagedApi({ ...backend, failBatch: "batch 503" }),
      () => {},
    );
    failingSame.sync(live);
    await failingSame.whenIdle();
    const failingSameHtml = renderToStaticMarkup(
      <SameCallView state={failingSame.getSnapshot(live, [claudeInv])} />,
    );
    expect(failingSameHtml).toContain("batch 503");
    failingSame.dispose();

    // Recover after reconnect.
    backend.failInvocations = {};
    backend.failDiffs = {};
    live = applySseEvent(live, {
      event: "ready",
      data: { cursor: { runsUpdatedAt: 2500, invocationId: 2, eventId: 0 } },
    });
    batchCtrl.sync(live);
    sameCtrl.sync(live);
    await Promise.all([batchCtrl.whenIdle(), sameCtrl.whenIdle()]);

    const recoveredBatchHtml = renderToStaticMarkup(
      <BatchDetailView
        batchId="batch-1"
        state={batchCtrl.getSnapshot(live)}
        onSelectLeft={() => {}}
        onSelectRight={() => {}}
      />,
    );
    expect(recoveredBatchHtml).not.toContain("diff 503");
    expect(recoveredBatchHtml).toContain("ok.txt");

    const recoveredSameHtml = renderToStaticMarkup(
      <SameCallView state={sameCtrl.getSnapshot(live, [claudeInv])} />,
    );
    expect(recoveredSameHtml).toContain("22 ms");
    expect(recoveredSameHtml).not.toContain("Could not load calls");

    batchCtrl.dispose();
    sameCtrl.dispose();
  });
});

describe("SQLite + Hono + EventHub sequential batch integration", () => {
  const dirs: string[] = [];
  const stores: TraceStore[] = [];
  const hubs: EventHub[] = [];

  afterEach(() => {
    for (const h of hubs.splice(0)) h.close();
    for (const s of stores.splice(0)) s.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("staged real SQLite writes + live hub events converge to the exact fresh load view", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tracecage-51-int-"));
    dirs.push(dir);
    const store = openTraceStore({ dbPath: join(dir, "t.db") });
    stores.push(store);
    const hub = new EventHub(store, 25);
    hubs.push(hub);
    const app = createApp({ store, hub });

    const client: ComparisonApi = {
      async getBatch(id) {
        const res = await app.request(`/api/batches/${encodeURIComponent(id)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<BatchResponse>;
      },
      async listInvocations(runId) {
        const res = await app.request(`/api/runs/${encodeURIComponent(runId)}/invocations`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<InvocationsResponse>;
      },
      async getDiff(runId) {
        const res = await app.request(`/api/runs/${encodeURIComponent(runId)}/diff`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<DiffResponse>;
      },
    };

    const batchId = "batch-real-1";
    const claude = store.createRun({
      id: "run-claude",
      batchId,
      agent: "claude",
      scenarioName: "real-seq",
      prompt: "echo hi",
      workspaceSrc: "/w",
      startedAt: 1000,
    });

    let live: UiState = emptyUiState;
    const controller = new BatchComparisonController(batchId, client, () => {});
    const unsubscribe = hub.subscribe((ev) => {
      live = applySseEvent(live, { event: ev.event, data: ev.data } as LiveEvent);
      controller.sync(live);
    });

    controller.sync(live);
    await controller.whenIdle();
    expect(controller.getSnapshot(live).entries?.map((e) => e.run.agent)).toEqual(["claude"]);

    // Agent 1 records call, finishes, then saves diff (testing saveDiff after finishRun too!).
    const claudeInv = store.recordInvocation({
      runId: claude.id,
      serverName: "ref",
      transport: "stdio",
      method: "tools/call",
      toolName: "echo",
      args: { text: "hi" },
      response: { content: [{ type: "text", text: "hi" }] },
      latencyMs: 18,
      status: "ok",
    });
    store.finishRun(claude.id, { status: "success", exitCode: 0, finishedAt: 1500 });
    store.saveDiff(claude.id, {
      files: [{ path: "a.txt", status: "added" }],
      patch:
        "diff --git a/a.txt b/a.txt\nnew file mode 100644\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+a\n",
    });

    // Open SameCall on claude's call BEFORE codex starts.
    const sameCtrl = new SameCallController(batchId, claude.id, claudeInv, client, () => {});
    const unsubSame = hub.subscribe((ev) => {
      live = applySseEvent(live, { event: ev.event, data: ev.data } as LiveEvent);
      sameCtrl.sync(live);
    });
    sameCtrl.sync(live);
    await sameCtrl.whenIdle();
    expect(sameCtrl.getSnapshot(live, [claudeInv]).peers).toHaveLength(0);

    // Agent 2 starts, calls echo, saves diff, finishes.
    const codex = store.createRun({
      id: "run-codex",
      batchId,
      agent: "codex",
      scenarioName: "real-seq",
      prompt: "echo hi",
      workspaceSrc: "/w",
      startedAt: 2000,
    });
    store.recordInvocation({
      runId: codex.id,
      serverName: "ref",
      transport: "stdio",
      method: "tools/call",
      toolName: "echo",
      args: { text: "hi" },
      response: { content: [{ type: "text", text: "hi" }] },
      latencyMs: 42,
      status: "ok",
    });
    store.saveDiff(codex.id, {
      files: [{ path: "b.txt", status: "added" }],
      patch:
        "diff --git a/b.txt b/b.txt\nnew file mode 100644\n--- /dev/null\n+++ b/b.txt\n@@ -0,0 +1 @@\n+b\n",
    });
    store.finishRun(codex.id, { status: "success", exitCode: 0, finishedAt: 2500 });

    // Wait for EventHub poll (25ms interval) + controller fetches to settle.
    await Bun.sleep(150);
    await Promise.all([controller.whenIdle(), sameCtrl.whenIdle()]);
    unsubscribe();
    unsubSame();

    const freshBatch = new BatchComparisonController(batchId, client, () => {});
    freshBatch.sync(emptyUiState);
    await freshBatch.whenIdle();
    expect(
      renderToStaticMarkup(
        <BatchDetailView
          batchId={batchId}
          state={controller.getSnapshot(live)}
          onSelectLeft={() => {}}
          onSelectRight={() => {}}
        />,
      ),
    ).toBe(
      renderToStaticMarkup(
        <BatchDetailView
          batchId={batchId}
          state={freshBatch.getSnapshot(emptyUiState)}
          onSelectLeft={() => {}}
          onSelectRight={() => {}}
        />,
      ),
    );

    const freshSame = new SameCallController(batchId, claude.id, claudeInv, client, () => {});
    freshSame.sync(emptyUiState);
    await freshSame.whenIdle();
    expect(
      renderToStaticMarkup(<SameCallView state={sameCtrl.getSnapshot(live, [claudeInv])} />),
    ).toBe(
      renderToStaticMarkup(
        <SameCallView state={freshSame.getSnapshot(emptyUiState, [claudeInv])} />,
      ),
    );

    controller.dispose();
    sameCtrl.dispose();
    freshBatch.dispose();
    freshSame.dispose();
  });
});
