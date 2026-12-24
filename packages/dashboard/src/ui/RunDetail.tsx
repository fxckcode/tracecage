import type { Run, RunEvent, StoredInvocation, StoredWorkspaceDiff } from "@tracecage/core";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { InvocationDetail, RunOverview, type RunTab, ServerDetail } from "./SpanDetail.js";
import { TraceTree } from "./TraceTree.js";
import { api } from "./api.js";
import { AgentTile, StatusText } from "./components.js";
import { runHref } from "./hooks.js";
import { shortId } from "./lib/runs.js";
import { type UiState, formatMs, formatStarted } from "./lib/state.js";
import {
  DIFF_SPAN_ID,
  RUN_SPAN_ID,
  type Span,
  type TraceFilter,
  type TraceGrouping,
  buildTrace,
  defaultSpanId,
  flattenTrace,
  traceStats,
} from "./lib/trace.js";

function mergeById<T extends { id: number }>(stored: T[], live: T[] | undefined): T[] {
  const seen = new Map(stored.map((item) => [item.id, item]));
  for (const item of live ?? []) seen.set(item.id, item);
  return [...seen.values()].sort((a, b) => a.id - b.id);
}

/** Ticks once per second while `active`, so a running trace keeps growing. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function Stat({ label, children, tone }: { label: string; children: ReactNode; tone?: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className={tone}>{children}</dd>
    </div>
  );
}

export function RunDetail({
  runId,
  initialSpan,
  live,
}: {
  runId: string;
  initialSpan?: string;
  live: UiState;
}) {
  const [run, setRun] = useState<Run | null>(null);
  const [invocations, setInvocations] = useState<StoredInvocation[]>([]);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [diff, setDiff] = useState<StoredWorkspaceDiff | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [picked, setPicked] = useState(initialSpan);
  const [tab, setTab] = useState<RunTab>("overview");
  const [filter, setFilter] = useState<TraceFilter>("all");
  const [groupBy, setGroupBy] = useState<TraceGrouping>("server");
  const [timeline, setTimeline] = useState(false);
  const [showDetail, setShowDetail] = useState(initialSpan !== undefined);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());

  // biome-ignore lint/correctness/useExhaustiveDependencies: reconcile on SSE reconnect
  useEffect(() => {
    let cancelled = false;
    Promise.all([api.getRun(runId), api.listInvocations(runId), api.listEvents(runId)])
      .then(([detail, inv, ev]) => {
        if (cancelled) return;
        setRun(detail.run);
        setInvocations(inv.invocations);
        setEvents(ev.events);
        setError(null);
      })
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [runId, live.reconnects]);

  // Merge live updates for the open run (newer updatedAt wins).
  const liveRun = live.runs.find((r) => r.id === runId);
  const shownRun = liveRun && (!run || liveRun.updatedAt >= run.updatedAt) ? liveRun : run;
  const finishedAt = shownRun?.finishedAt ?? null;
  const updatedAt = shownRun?.updatedAt ?? 0;
  const liveInvocations = live.invocations[runId];
  const liveEvents = live.events[runId];
  const shownInvocations = useMemo(
    () => mergeById(invocations, liveInvocations),
    [invocations, liveInvocations],
  );
  const shownEvents = useMemo(() => mergeById(events, liveEvents), [events, liveEvents]);

  // The diff has no SSE event and is stored when the run ends, so read it again on update/reconnect.
  // biome-ignore lint/correctness/useExhaustiveDependencies: finishedAt, updatedAt, and reconnects are refresh signals
  useEffect(() => {
    let cancelled = false;
    api
      .getDiff(runId)
      .then((d) => {
        if (cancelled) return;
        setDiff(d.diff);
        setDiffError(null);
      })
      .catch((e) => !cancelled && setDiffError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [runId, finishedAt, updatedAt, live.reconnects]);

  const now = useNow(shownRun?.status === "running");
  const stats = useMemo(() => traceStats(shownInvocations), [shownInvocations]);

  if (error)
    return (
      <section className="blank" aria-label="Run detail">
        <h1>{error === "run not found" ? "Run not found" : "The run could not be loaded"}</h1>
        <p className="mono muted">{error === "run not found" ? runId : error}</p>
        <a className="button" href="#/">
          Back to runs
        </a>
      </section>
    );
  if (!shownRun) return <p className="blank muted">Loading run</p>;

  const root = buildTrace(shownRun, shownInvocations, { filter, groupBy, now });
  const rows = flattenTrace(root, collapsed);
  const diffText = diff
    ? `+${diff.filesAdded} ~${diff.filesModified} -${diff.filesDeleted}`
    : diffError
      ? "error"
      : "—";
  if (diff && filter === "all") {
    const span: Span = {
      id: DIFF_SPAN_ID,
      kind: "diff",
      label: "Workspace diff",
      start: root.end,
      end: root.end,
      latencyMs: null,
      failed: false,
      invocation: null,
      children: [],
    };
    rows.push({ span, depth: 1 });
  }

  // Look the selection up in the unfiltered tree: hiding its row must not close the detail.
  const everything = flattenTrace(buildTrace(shownRun, shownInvocations, { now }));
  const find = (id: string | undefined) => everything.find((r) => r.span.id === id)?.span;
  const onDiff = picked === DIFF_SPAN_ID;
  const span =
    (onDiff ? find(RUN_SPAN_ID) : find(picked)) ?? find(defaultSpanId(shownInvocations)) ?? root;
  const selected = onDiff ? DIFF_SPAN_ID : span.id;

  const select = (id: string) => {
    setPicked(id);
    setTab(id === DIFF_SPAN_ID ? "diff" : "overview");
    setShowDetail(true);
    // Keeps the address shareable without adding a history entry per row.
    history.replaceState(null, "", runHref(runId, id));
  };
  const toggle = (id: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const total = root.end - root.start;
  const share = total > 0 ? `, ${Math.round((stats.mcpMs / total) * 100)}%` : "";

  return (
    <section aria-label="Run detail" className="run">
      <header className="run-head">
        <div className="run-title">
          <a href="#/" className="muted">
            Runs
          </a>
          <span className="muted" aria-hidden="true">
            /
          </span>
          <h1 className="ellipsis">{shownRun.scenarioName}</h1>
          <StatusText run={shownRun} />
          <span className="run-agent">
            <AgentTile agent={shownRun.agent} />
            {shownRun.agent}
          </span>
          <span className="mono muted">{formatStarted(shownRun.startedAt)}</span>
          <span className="mono muted" title={shownRun.id}>
            {shortId(shownRun.id)}
          </span>
          {shownRun.batchId && (
            <a className="button push" href={`#/batches/${encodeURIComponent(shownRun.batchId)}`}>
              Compare batch
            </a>
          )}
        </div>
        <dl className="stats">
          <Stat label="Tool calls">{stats.toolCalls}</Stat>
          <Stat label="Errors" tone={stats.errors > 0 ? "error-text" : undefined}>
            {stats.errors}
          </Stat>
          <Stat label="Duration">{formatMs(total)}</Stat>
          <Stat label="Time in MCP">
            {shownInvocations.length > 0 ? `${formatMs(stats.mcpMs)}${share}` : "—"}
          </Stat>
          <Stat label="P95 tool latency">{formatMs(stats.p95ToolMs)}</Stat>
          <Stat label="Files">{diffText}</Stat>
          <Stat label="Exit code">{shownRun.exitCode ?? "—"}</Stat>
        </dl>
      </header>

      <div className={`trace ${timeline ? "trace-wide" : ""} ${showDetail ? "show-detail" : ""}`}>
        <div className="trace-tree">
          <div className="trace-bar">
            <h2>Trace</h2>
            <select
              aria-label="Show"
              value={filter}
              onChange={(e) => setFilter(e.target.value as TraceFilter)}
            >
              <option value="all">All spans</option>
              <option value="calls">Tool calls</option>
              <option value="errors">Errors</option>
            </select>
            <select
              aria-label="Group"
              value={groupBy}
              onChange={(e) => setGroupBy(e.target.value as TraceGrouping)}
            >
              <option value="server">By server</option>
              <option value="time">By time</option>
            </select>
            <button
              type="button"
              className="button timeline-toggle"
              aria-pressed={timeline}
              onClick={() => setTimeline((t) => !t)}
            >
              Timeline
            </button>
          </div>
          <TraceTree
            rows={rows}
            root={root}
            selected={selected}
            collapsed={collapsed}
            onSelect={select}
            onToggle={toggle}
          />
          {filter !== "all" && root.children.length === 0 && (
            <p className="empty tree-empty">
              {filter === "calls" ? "No tool calls recorded." : "No failed requests."}
            </p>
          )}
        </div>
        <div className="trace-detail">
          <button type="button" className="button back" onClick={() => setShowDetail(false)}>
            Back to trace
          </button>
          {span.invocation ? (
            <InvocationDetail
              key={span.id}
              span={span}
              inv={span.invocation}
              run={shownRun}
              siblings={shownInvocations}
              live={live}
            />
          ) : span.kind === "server" ? (
            <ServerDetail span={span} invocations={shownInvocations} />
          ) : (
            <RunOverview
              run={shownRun}
              span={span}
              tab={tab}
              onTab={(next) => {
                select(next === "diff" ? DIFF_SPAN_ID : RUN_SPAN_ID);
                setTab(next);
              }}
              invocations={shownInvocations}
              events={shownEvents}
              diff={diff}
              diffError={diffError}
            />
          )}
        </div>
      </div>
    </section>
  );
}
