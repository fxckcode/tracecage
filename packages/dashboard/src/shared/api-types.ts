import type {
  BatchInfo,
  ChangeCursor,
  InvocationMatch,
  Run,
  RunEvent,
  RunSummary,
  StoredInvocation,
  StoredWorkspaceDiff,
  TraceStats,
  TraceTotals,
} from "@tracecage/core";

export interface RunWithSummary {
  run: Run;
  summary: RunSummary;
}

export interface RunsResponse {
  runs: RunWithSummary[];
  /** Matches before pagination. */
  total: number;
}

export interface AgentsResponse {
  /** The most recent run of each agent, over the whole history. */
  agents: Run[];
}

export type TotalsResponse = TraceTotals;

export interface RunDetailResponse {
  run: Run;
  summary: RunSummary;
}

export interface InvocationsResponse {
  invocations: StoredInvocation[];
}

export interface InvocationSearchResponse {
  invocations: InvocationMatch[];
  /** Matches before pagination. */
  total: number;
}

export type StatsResponse = TraceStats;

export interface RunEventsResponse {
  events: RunEvent[];
}

export interface DiffResponse {
  diff: StoredWorkspaceDiff | null;
}

export interface BatchesResponse {
  batches: BatchInfo[];
}

export interface DiffCounts {
  filesAdded: number;
  filesModified: number;
  filesDeleted: number;
}

export interface BatchEntry {
  run: Run;
  summary: RunSummary;
  diff: DiffCounts | null;
}

export interface BatchResponse {
  batchId: string;
  scenarioName: string;
  entries: BatchEntry[];
}

export interface ErrorResponse {
  error: string;
}

/** SSE event names and their JSON payload shapes on /api/events. */
export interface SseEventMap {
  ready: { cursor: ChangeCursor };
  "run.updated": RunWithSummary;
  "invocation.created": StoredInvocation;
  "run_event.created": RunEvent;
}

export type SseEventName = keyof SseEventMap;
