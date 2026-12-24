import type {
  ChangeCursor,
  McpInvocation,
  Run,
  RunEvent,
  RunSummary,
  WorkspaceDiff,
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
  invocations: McpInvocation[];
}

export interface RunEventsResponse {
  events: RunEvent[];
}

export interface DiffResponse {
  diff: WorkspaceDiff | null;
}

export interface ErrorResponse {
  error: string;
}

/** SSE event names and their JSON payload shapes on /api/events. */
export interface SseEventMap {
  ready: { cursor: ChangeCursor };
  "run.updated": RunWithSummary;
  "invocation.created": McpInvocation;
  "run_event.created": RunEvent;
}

export type SseEventName = keyof SseEventMap;
