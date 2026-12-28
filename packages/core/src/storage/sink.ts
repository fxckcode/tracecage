import { join } from "node:path";
import type { WorkspaceDiff } from "../sandbox/diff.js";
import type { McpInvocation, RunRecord, TraceSink } from "../trace.js";
import { traceHome } from "../trace.js";
import type { DiffFile, InvocationErrorClass, TraceStore } from "./index.js";

/**
 * Derives the per-file status list from a unified patch produced by
 * parseDiffOutput/DIFF_SCRIPT (`diff --git` headers plus git mode markers).
 */
function filesFromPatch(patch: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: { path: string; status: DiffFile["status"] } | null = null;
  for (const line of patch.split("\n")) {
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (header) {
      if (current) files.push(current);
      current = { path: header[2] as string, status: "modified" };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("new file mode")) current.status = "added";
    else if (line.startsWith("deleted file mode")) current.status = "deleted";
  }
  if (current) files.push(current);
  return files;
}

/**
 * TraceSink port backed by the SQLite TraceStore: run rows keep the runner's
 * own ids, and a run is finished when saveRun is called with a non-running
 * status (non-zero exit maps to the `container` error class).
 */
export class SqliteTraceSink implements TraceSink {
  constructor(private readonly store: TraceStore) {}

  saveRun(run: RunRecord): void {
    const existing = this.store.getRun(run.id);
    if (!existing) {
      this.store.createRun({
        id: run.id,
        batchId: run.batchId,
        agent: run.agent,
        scenarioName: run.scenarioName,
        prompt: run.prompt,
        workspaceSrc: run.workspaceSrc,
        startedAt: Date.parse(run.startedAt) || undefined,
      });
    } else if (existing.status !== "running") {
      return; // already finished; keep the first terminal state
    }
    if (run.status !== "running") {
      this.store.finishRun(run.id, {
        status: run.status,
        exitCode: run.exitCode,
        errorClass: run.status === "error" && !run.verdict ? "container" : undefined,
        errorMessage:
          run.status === "error"
            ? (run.errorMessage ?? `run exited ${run.exitCode ?? "unknown"}`)
            : undefined,
        finishedAt: run.finishedAt ? Date.parse(run.finishedAt) || undefined : undefined,
      });
    }
  }

  saveInvocation(runId: string, invocation: McpInvocation): void {
    this.store.recordInvocation({
      runId,
      serverName: invocation.serverName,
      transport: invocation.transport,
      method: invocation.method,
      toolName: invocation.toolName,
      args: invocation.args,
      response: invocation.response,
      latencyMs: invocation.latencyMs,
      status: invocation.status,
      errorClass: (invocation.errorClass ?? undefined) as InvocationErrorClass | undefined,
      errorMessage: invocation.errorMessage,
      createdAt: Date.parse(invocation.createdAt) || undefined,
    });
  }

  saveDiff(runId: string, diff: WorkspaceDiff): void {
    this.store.saveDiff(runId, { files: filesFromPatch(diff.patch), patch: diff.patch });
  }

  saveEvent(runId: string, event: { type: string; message: string }): void {
    this.store.addEvent({ runId, type: event.type, message: event.message });
  }

  close(): void {
    this.store.close();
  }
}

/** Fans every TraceSink call out to several sinks (e.g. SQLite + run files). */
export class CompositeTraceSink implements TraceSink {
  constructor(private readonly sinks: TraceSink[]) {}

  saveRun(run: RunRecord): void {
    for (const sink of this.sinks) sink.saveRun(run);
  }

  saveInvocation(runId: string, invocation: McpInvocation): void {
    for (const sink of this.sinks) sink.saveInvocation(runId, invocation);
  }

  saveDiff(runId: string, diff: WorkspaceDiff): void {
    for (const sink of this.sinks) sink.saveDiff(runId, diff);
  }

  saveEvent(runId: string, event: { type: string; message: string }): void {
    for (const sink of this.sinks) sink.saveEvent?.(runId, event);
  }

  runDir(runId: string): string {
    for (const sink of this.sinks) {
      const dir = sink.runDir?.(runId);
      if (dir) return dir;
    }
    return join(traceHome(), "runs", runId);
  }
}
