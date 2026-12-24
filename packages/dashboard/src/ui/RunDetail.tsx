import type {
  Run,
  RunEvent,
  RunSummary,
  StoredInvocation,
  StoredWorkspaceDiff,
} from "@tracecage/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.js";
import { DiffView, InvocationTimeline } from "./components.js";
import { statusBadge } from "./lib/badges.js";
import { type UiState, formatDuration, formatMs, formatTimestamp } from "./lib/state.js";

type LogFilter = "all" | "stdout" | "stderr";

function Logs({ events }: { events: RunEvent[] }) {
  const [filter, setFilter] = useState<LogFilter>("all");
  const bottomRef = useRef<HTMLDivElement>(null);
  const shown = events.filter((e) => filter === "all" || e.type === filter);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-scroll whenever the shown list changes
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [shown.length]);
  return (
    <div>
      <div className="toolbar">
        {(["all", "stdout", "stderr"] as LogFilter[]).map((f) => (
          <button
            key={f}
            type="button"
            className={filter === f ? "chip chip-active" : "chip"}
            onClick={() => setFilter(f)}
            aria-pressed={filter === f}
          >
            {f}
          </button>
        ))}
      </div>
      <div className="logs" role="log">
        {shown.length === 0 && <p className="empty">No log events.</p>}
        {shown.map((e) => (
          <div key={e.id} className={`log-line log-${e.type}`}>
            <span className="muted">{formatTimestamp(e.createdAt)}</span>{" "}
            <span className="log-type">{e.type}</span>{" "}
            <span>{e.message ?? (e.data !== null ? JSON.stringify(e.data) : "")}</span>
          </div>
        ))}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}

type Tab = "invocations" | "diff" | "logs";

export function RunDetail({ runId, live }: { runId: string; live: UiState }) {
  const [tab, setTab] = useState<Tab>("invocations");
  const [run, setRun] = useState<Run | null>(null);
  const [summary, setSummary] = useState<RunSummary | null>(null);
  const [invocations, setInvocations] = useState<StoredInvocation[]>([]);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [diff, setDiff] = useState<StoredWorkspaceDiff | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api.getRun(runId),
      api.listInvocations(runId),
      api.listEvents(runId),
      api.getDiff(runId),
    ])
      .then(([detail, inv, ev, d]) => {
        if (cancelled) return;
        setRun(detail.run);
        setSummary(detail.summary);
        setInvocations(inv.invocations);
        setEvents(ev.events);
        setDiff(d.diff);
      })
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, [runId]);

  // Merge live updates for the open run.
  const liveRun = live.runs.find((r) => r.id === runId);
  const shownRun = liveRun ?? run;
  const shownSummary = live.summaries[runId] ?? summary;
  const shownInvocations = useMemo(() => {
    const seen = new Map(invocations.map((i) => [i.id, i]));
    for (const i of live.invocations[runId] ?? []) seen.set(i.id, i);
    return [...seen.values()].sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  }, [invocations, live.invocations, runId]);
  const shownEvents = useMemo(() => {
    const seen = new Map(events.map((e) => [e.id, e]));
    for (const e of live.events[runId] ?? []) seen.set(e.id, e);
    return [...seen.values()].sort((a, b) => a.id - b.id);
  }, [events, live.events, runId]);

  if (error)
    return (
      <p role="alert" className="error-text">
        {error}
      </p>
    );
  if (!shownRun) return <p className="empty">Loading…</p>;

  const badge = statusBadge(shownRun);
  return (
    <section aria-label="Run detail">
      <p>
        <a href="#/">← all runs</a>
      </p>
      <header className="run-header">
        <h1>
          {shownRun.scenarioName} <span className={`badge badge-${badge.tone}`}>{badge.label}</span>
        </h1>
        <div className="kv">
          <span>agent</span>
          <span>
            {shownRun.agent}
            {shownRun.agentVersion ? `@${shownRun.agentVersion}` : ""}
          </span>
          <span>started</span>
          <span>{formatTimestamp(shownRun.startedAt)}</span>
          <span>duration</span>
          <span>{formatDuration(shownRun.startedAt, shownRun.finishedAt)}</span>
          <span>exit code</span>
          <span>{shownRun.exitCode ?? "—"}</span>
          <span>calls</span>
          <span>{shownSummary?.invocationCount ?? "—"}</span>
          <span>errors</span>
          <span>{shownSummary?.errorCount ?? "—"}</span>
          <span>avg latency</span>
          <span>{formatMs(shownSummary?.avgLatencyMs)}</span>
          <span>p95 latency</span>
          <span>{formatMs(shownSummary?.p95LatencyMs)}</span>
          {shownRun.errorMessage && (
            <>
              <span>error</span>
              <span className="error-text">{shownRun.errorMessage}</span>
            </>
          )}
        </div>
      </header>

      <nav className="tabs" aria-label="Run sections">
        {(["invocations", "diff", "logs"] as Tab[]).map((t) => (
          <button
            key={t}
            type="button"
            className={tab === t ? "chip chip-active" : "chip"}
            aria-pressed={tab === t}
            onClick={() => setTab(t)}
          >
            {t}
          </button>
        ))}
      </nav>

      {tab === "invocations" && <InvocationTimeline invocations={shownInvocations} />}
      {tab === "diff" && <DiffView diff={diff} />}
      {tab === "logs" && <Logs events={shownEvents} />}
    </section>
  );
}
