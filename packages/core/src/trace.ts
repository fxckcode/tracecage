import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { WorkspaceDiff } from "./sandbox/diff.js";

export type RunStatus = "running" | "success" | "error" | "no_mcp_called";
export type ErrorClass = "transport" | "json_rpc" | "tool";

export interface RunRecord {
  id: string;
  /** Groups runs launched together by `tracecage run --agents a,b` (issue #12). */
  batchId?: string;
  agent: string;
  scenarioName: string;
  prompt: string;
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number;
  workspaceSrc: string;
  /** Reason recorded when status is "error" (e.g. a failed batch member). */
  errorMessage?: string;
  /** Set by a QA scenario; a failed verdict is not a failure of the sandbox. */
  verdict?: string;
}

export interface McpInvocation {
  serverName: string;
  transport: "stdio" | "streamable_http" | "sse";
  method: string;
  toolName?: string;
  args?: unknown;
  response?: unknown;
  latencyMs: number;
  status: "ok" | "error";
  errorClass: ErrorClass | null;
  errorMessage?: string;
  createdAt: string;
}

/**
 * Persistence port for run results. The SQLite layer (#2) implements this; until then
 * {@link FileTraceSink} keeps the same data as plain files.
 */
export interface TraceSink {
  saveRun(run: RunRecord): void;
  saveInvocation(runId: string, invocation: McpInvocation): void;
  saveDiff(runId: string, diff: WorkspaceDiff): void;
  /** Container/agent output chunks ("stdout" | "stderr" or other stream types). */
  saveEvent?(runId: string, event: { type: string; message: string }): void;
  /** Directory where per-run artifacts are stored, if the sink keeps any. */
  runDir?(runId: string): string;
}

export function traceHome(env: Record<string, string | undefined> = process.env): string {
  return env.TRACECAGE_HOME || join(homedir(), ".tracecage");
}

export class FileTraceSink implements TraceSink {
  constructor(private readonly home: string = traceHome()) {}

  runDir(runId: string): string {
    const dir = join(this.home, "runs", runId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  saveRun(run: RunRecord): void {
    writeFileSync(join(this.runDir(run.id), "run.json"), `${JSON.stringify(run, null, 2)}\n`);
  }

  saveInvocation(runId: string, invocation: McpInvocation): void {
    appendFileSync(
      join(this.runDir(runId), "invocations.jsonl"),
      `${JSON.stringify(invocation)}\n`,
    );
  }

  saveDiff(runId: string, { patch, ...summary }: WorkspaceDiff): void {
    const dir = this.runDir(runId);
    writeFileSync(join(dir, "diff.json"), `${JSON.stringify(summary, null, 2)}\n`);
    writeFileSync(join(dir, "diff.patch"), patch);
  }
}
