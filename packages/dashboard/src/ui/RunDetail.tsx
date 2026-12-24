import type {
  Run,
  RunEvent,
  RunSummary,
  StoredInvocation,
  StoredWorkspaceDiff,
} from "@tracecage/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.js";
import { statusBadge } from "./lib/badges.js";
import { splitUnifiedDiff } from "./lib/diff.js";
import {
  type UiState,
  formatDuration,
  formatMs,
  formatTimestamp,
  latencyBarWidth,
} from "./lib/state.js";

function JsonBlock({ value }: { value: unknown }) {
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
}

function InvocationRow({ inv, maxLatency }: { inv: StoredInvocation; maxLatency: number }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="invocation">
      <button
        type="button"
        className="invocation-head"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={`dot ${inv.status === "ok" ? "dot-ok" : "dot-err"}`} />
        <span className="mono">{inv.serverName}</span>
        <span className="mono muted">{inv.method}</span>
        <span className="mono">{inv.toolName ?? "—"}</span>
        <span className="muted">{inv.transport}</span>
        <span className="latency">
          <span
            className="latency-bar"
            style={{ width: `${latencyBarWidth(inv.latencyMs, maxLatency)}%` }}
          />
          <span className="latency-label">{formatMs(inv.latencyMs)}</span>
        </span>
        {inv.status === "error" && (
          <span className="badge badge-error">{inv.errorClass ?? "error"}</span>
        )}
      </button>
      {open && (
        <div className="invocation-detail">
          <div className="kv">
            <span>time</span>
            <span>{formatTimestamp(inv.createdAt)}</span>
            <span>latency</span>
            <span>{formatMs(inv.latencyMs)}</span>
            {inv.errorClass && (
              <>
                <span>error class</span>
                <span>{inv.errorClass}</span>
                <span>error</span>
                <span>{inv.errorMessage}</span>
              </>
            )}
          </div>
          <h4>Args</h4>
          <JsonBlock value={inv.args} />
          <h4>Response</h4>
          <JsonBlock value={inv.response} />
        </div>
      )}
    </li>
  );
}

function InvocationTimeline({ invocations }: { invocations: StoredInvocation[] }) {
  const max = Math.max(0, ...invocations.map((i) => i.latencyMs));
  if (invocations.length === 0) return <p className="empty">No MCP invocations recorded.</p>;
  return (
    <ul className="invocations">
      {invocations.map((inv) => (
        <InvocationRow key={inv.id} inv={inv} maxLatency={max} />
      ))}
    </ul>
  );
}

function DiffView({ diff }: { diff: StoredWorkspaceDiff | null }) {
  if (!diff) return <p className="empty">No workspace diff recorded for this run.</p>;
  const sections = splitUnifiedDiff(diff.patch ?? "");
  return (
    <div>
      <p className="diff-counts">
        <span className="added">+{diff.filesAdded} added</span>{" "}
        <span className="modified">~{diff.filesModified} modified</span>{" "}
        <span className="deleted">-{diff.filesDeleted} deleted</span>
      </p>
      <ul className="file-list">
        {diff.files.map((f) => (
          <li key={f.path} className={`file-${f.status}`}>
            <span className="file-marker">
              {f.status === "added" ? "A" : f.status === "modified" ? "M" : "D"}
            </span>
            <span className="mono">{f.path}</span>
          </li>
        ))}
      </ul>
      {sections.map((s) => (
        <div key={s.path} className="patch">
          <div className="patch-head mono">{s.path}</div>
          <pre className="patch-body">
            {s.body.split("\n").map((line, i) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: diff lines are static per render
                key={i}
                className={
                  line.startsWith("+") && !line.startsWith("+++")
                    ? "line-add"
                    : line.startsWith("-") && !line.startsWith("---")
                      ? "line-del"
                      : "line-ctx"
                }
              >
                {line}
                {"\n"}
              </span>
            ))}
          </pre>
        </div>
      ))}
    </div>
  );
}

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
