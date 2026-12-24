import type { Run, RunEvent, RunSummary, StoredInvocation } from "@tracecage/core";
import type { SseEventMap, SseEventName } from "../../shared/api-types.js";

export interface UiState {
  /** Newest first by startedAt. */
  runs: Run[];
  summaries: Record<string, RunSummary>;
  invocations: Record<string, StoredInvocation[]>;
  events: Record<string, RunEvent[]>;
  /** Number of `ready` events received on /api/events. */
  readyCount: number;
  /** Incremented whenever /api/events reconnects or recovers after an error. */
  reconnects: number;
}

export const emptyUiState: UiState = {
  runs: [],
  summaries: {},
  invocations: {},
  events: {},
  readyCount: 0,
  reconnects: 0,
};

export type LiveEvent =
  | { event: "ready"; data: SseEventMap["ready"]; reconnected?: boolean }
  | {
      [K in Exclude<SseEventName, "ready">]: { event: K; data: SseEventMap[K] };
    }[Exclude<SseEventName, "ready">];

function sameRun(a: Run, b: Run): boolean {
  return (
    a.id === b.id &&
    a.batchId === b.batchId &&
    a.agent === b.agent &&
    a.agentVersion === b.agentVersion &&
    a.scenarioName === b.scenarioName &&
    a.prompt === b.prompt &&
    a.status === b.status &&
    a.errorClass === b.errorClass &&
    a.errorMessage === b.errorMessage &&
    a.startedAt === b.startedAt &&
    a.finishedAt === b.finishedAt &&
    a.updatedAt === b.updatedAt &&
    a.exitCode === b.exitCode &&
    a.workspaceSrc === b.workspaceSrc
  );
}

function sameSummary(a: RunSummary | undefined, b: RunSummary | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.protocolRequestCount === b.protocolRequestCount &&
    a.protocolErrorCount === b.protocolErrorCount &&
    a.transportErrorCount === b.transportErrorCount &&
    a.jsonRpcErrorCount === b.jsonRpcErrorCount &&
    a.toolCallCount === b.toolCallCount &&
    a.failedToolCallCount === b.failedToolCallCount &&
    a.avgToolLatencyMs === b.avgToolLatencyMs &&
    a.p95ToolLatencyMs === b.p95ToolLatencyMs &&
    a.durationMs === b.durationMs &&
    a.toolsInvoked?.length === b.toolsInvoked?.length &&
    (a.toolsInvoked ?? []).every((tool, i) => tool === b.toolsInvoked?.[i])
  );
}

function upsertRun(runs: Run[], run: Run): Run[] {
  const idx = runs.findIndex((r) => r.id === run.id);
  const next = idx === -1 ? [...runs, run] : runs.map((r) => (r.id === run.id ? run : r));
  next.sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
  return next;
}

function appendById<T extends { id: number }>(list: T[] | undefined, item: T): T[] {
  const base = list ?? [];
  if (base.some((x) => x.id === item.id)) return base;
  return [...base, item];
}

/** Pure reducer applied to each SSE event; safe to test without a DOM. */
export function applySseEvent(state: UiState, message: LiveEvent): UiState {
  switch (message.event) {
    case "ready": {
      const reconnected = Boolean(message.reconnected) || state.readyCount > 0;
      return {
        ...state,
        readyCount: state.readyCount + 1,
        reconnects: state.reconnects + (reconnected ? 1 : 0),
      };
    }
    case "run.updated": {
      const { run, summary } = message.data;
      const existing = state.runs.find((r) => r.id === run.id);
      if (existing) {
        const isStale =
          run.updatedAt < existing.updatedAt &&
          !(existing.status === "running" && run.status !== "running");
        if (isStale) return state;
        if (sameRun(existing, run) && sameSummary(state.summaries[run.id], summary)) {
          return state;
        }
      }
      return {
        ...state,
        runs: upsertRun(state.runs, run),
        summaries: { ...state.summaries, [run.id]: summary },
      };
    }
    case "invocation.created": {
      const inv = message.data;
      const prev = state.invocations[inv.runId];
      const next = appendById(prev, inv);
      if (next === prev) return state;
      return {
        ...state,
        invocations: {
          ...state.invocations,
          [inv.runId]: next,
        },
      };
    }
    case "run_event.created": {
      const ev = message.data;
      const prev = state.events[ev.runId];
      const next = appendById(prev, ev);
      if (next === prev) return state;
      return {
        ...state,
        events: { ...state.events, [ev.runId]: next },
      };
    }
    default:
      return state;
  }
}

/** Width in % of a latency bar relative to the max latency in the run. */
export function latencyBarWidth(latencyMs: number, maxLatencyMs: number): number {
  if (maxLatencyMs <= 0) return 0;
  return Math.min(100, Math.max(2, (latencyMs / maxLatencyMs) * 100));
}

export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function formatDuration(startedAt: number, finishedAt: number | null): string {
  if (finishedAt === null) return "running";
  return formatMs(finishedAt - startedAt);
}

/** Time of day, preceded by the date when it is not today. For lists that span several days. */
export function formatStarted(epochMs: number, now = new Date()): string {
  const date = new Date(epochMs);
  if (date.toDateString() === now.toDateString()) return formatTimestamp(epochMs);
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const day = date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
  return `${day}, ${time}`;
}

export function formatTimestamp(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString();
}
