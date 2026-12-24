import type { Run, RunEvent, RunSummary, StoredInvocation } from "@tracecage/core";
import type { SseEventMap, SseEventName } from "../../shared/api-types.js";

export interface UiState {
  /** Newest first by startedAt. */
  runs: Run[];
  summaries: Record<string, RunSummary>;
  invocations: Record<string, StoredInvocation[]>;
  events: Record<string, RunEvent[]>;
}

export const emptyUiState: UiState = { runs: [], summaries: {}, invocations: {}, events: {} };

export interface LiveEvent<K extends SseEventName = SseEventName> {
  event: K;
  data: SseEventMap[K];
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
export function applySseEvent(state: UiState, { event, data }: LiveEvent): UiState {
  switch (event) {
    case "run.updated": {
      const { run, summary } = data as SseEventMap["run.updated"];
      return {
        ...state,
        runs: upsertRun(state.runs, run),
        summaries: { ...state.summaries, [run.id]: summary },
      };
    }
    case "invocation.created": {
      const inv = data as SseEventMap["invocation.created"];
      return {
        ...state,
        invocations: {
          ...state.invocations,
          [inv.runId]: appendById(state.invocations[inv.runId], inv),
        },
      };
    }
    case "run_event.created": {
      const ev = data as SseEventMap["run_event.created"];
      return {
        ...state,
        events: { ...state.events, [ev.runId]: appendById(state.events[ev.runId], ev) },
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
