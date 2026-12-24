import type {
  ChangeCursor,
  Run,
  RunEvent,
  RunSummary,
  StoredInvocation,
  StoredWorkspaceDiff,
} from "@tracecage/core";

export interface RunWithSummary {
  run: Run;
  summary: RunSummary;
}

export interface RunsResponse {
  runs: RunWithSummary[];
}

export interface RunDetailResponse {
  run: Run;
  summary: RunSummary;
}

export interface InvocationsResponse {
  invocations: StoredInvocation[];
}

export interface RunEventsResponse {
  events: RunEvent[];
}

export interface DiffResponse {
  diff: StoredWorkspaceDiff | null;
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
