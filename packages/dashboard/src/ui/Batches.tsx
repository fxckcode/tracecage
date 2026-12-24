import type { BatchInfo, StoredInvocation, StoredWorkspaceDiff } from "@tracecage/core";
import { useEffect, useMemo, useState } from "react";
import type { BatchEntry } from "../shared/api-types.js";
import { api } from "./api.js";
import { AgentTile, DiffView, InvocationList, StatusText, listRoles } from "./components.js";
import { runHref } from "./hooks.js";
import { buildComparisonMatrix } from "./lib/compare.js";
import { type UiState, formatTimestamp } from "./lib/state.js";

export function BatchesList() {
  const [batches, setBatches] = useState<BatchInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listBatches()
      .then((r) => !cancelled && setBatches(r.batches))
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <section aria-label="Comparisons" className="page">
      <div className="toolbar">
        <h1>Comparisons</h1>
      </div>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      <div className="card table-wrap">
        <table role={listRoles.table} className="runs-table">
          <thead role={listRoles.group}>
            <tr role={listRoles.row}>
              <th role={listRoles.header}>Batch</th>
              <th role={listRoles.header}>Scenario</th>
              <th role={listRoles.header}>Started</th>
              <th role={listRoles.header}>Agents</th>
              <th role={listRoles.header}>Status</th>
            </tr>
          </thead>
          <tbody role={listRoles.group}>
            {(batches ?? []).map((b) => (
              <tr role={listRoles.row} key={b.batchId}>
                <td role={listRoles.cell} data-label="Batch">
                  <a href={`#/batches/${encodeURIComponent(b.batchId)}`} className="mono row-link">
                    {b.batchId.slice(0, 8)}
                  </a>
                </td>
                <td role={listRoles.cell} data-label="Scenario">
                  {b.scenarioName}
                </td>
                <td role={listRoles.cell} data-label="Started">
                  {formatTimestamp(b.startedAt)}
                </td>
                <td role={listRoles.cell} data-label="Agents">
                  <span className="run-agent">
                    {b.agents.map((a) => (
                      <AgentTile key={a} agent={a} />
                    ))}
                    <span className="sr-only">{b.agents.join(", ")}</span>
                  </span>
                </td>
                <td role={listRoles.cell} data-label="Status" className="muted">
                  {[
                    [b.statusCounts.success, "success"],
                    [b.statusCounts.error, "error"],
                    [b.statusCounts.no_mcp_called, "no call"],
                    [b.statusCounts.running, "running"],
                  ]
                    .filter(([count]) => count)
                    .map(([count, label]) => `${count} ${label}`)
                    .join(", ")}
                </td>
              </tr>
            ))}
            {batches?.length === 0 && (
              <tr role={listRoles.row}>
                <td role={listRoles.cell} colSpan={5} className="empty">
                  No comparisons yet. Run a scenario with --agents claude,codex.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** One inspector column: a run's invocations and diff for side-by-side view. */
function Inspector({ entry, live }: { entry: BatchEntry; live: UiState }) {
  const runId = entry.run.id;
  const [invocations, setInvocations] = useState<StoredInvocation[]>([]);
  const [diff, setDiff] = useState<StoredWorkspaceDiff | null>(null);

  useEffect(() => {
    let cancelled = false;
    setInvocations([]);
    setDiff(null);
    Promise.all([api.listInvocations(runId), api.getDiff(runId)])
      .then(([inv, d]) => {
        if (cancelled) return;
        setInvocations(inv.invocations);
        setDiff(d.diff);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [runId]);

  const shownInvocations = useMemo(() => {
    const seen = new Map(invocations.map((i) => [i.id, i]));
    for (const i of live.invocations[runId] ?? []) seen.set(i.id, i);
    return [...seen.values()].sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  }, [invocations, live.invocations, runId]);

  return (
    <div className="card inspector">
      <header>
        <AgentTile agent={entry.run.agent} />
        <h3>{entry.run.agent}</h3>
        <StatusText run={entry.run} />
        <a className="button push" href={runHref(runId)}>
          Open run
        </a>
      </header>
      <InvocationList invocations={shownInvocations} />
      <h4>Workspace diff</h4>
      <DiffView diff={diff} />
    </div>
  );
}

export function BatchDetail({ batchId, live }: { batchId: string; live: UiState }) {
  const [entries, setEntries] = useState<BatchEntry[] | null>(null);
  const [scenario, setScenario] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [left, setLeft] = useState(0);
  const [right, setRight] = useState(1);

  useEffect(() => {
    let cancelled = false;
    api
      .getBatch(batchId)
      .then((r) => {
        if (cancelled) return;
        setEntries(r.entries);
        setScenario(r.scenarioName);
      })
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, [batchId]);

  // Apply live run.updated events for members of this batch.
  const shown = useMemo(() => {
    if (!entries) return null;
    return entries
      .map((entry) => {
        const liveRun = live.runs.find((r) => r.id === entry.run.id && r.batchId === batchId);
        const liveSummary = live.summaries[entry.run.id];
        return liveRun || liveSummary
          ? { ...entry, run: liveRun ?? entry.run, summary: liveSummary ?? entry.summary }
          : entry;
      })
      .sort((a, b) => a.run.startedAt - b.run.startedAt);
  }, [entries, live.runs, live.summaries, batchId]);

  if (error)
    return (
      <section className="blank">
        <h1>The comparison could not be loaded</h1>
        <p role="alert" className="mono error-text">
          {error}
        </p>
      </section>
    );
  if (!shown) return <p className="blank muted">Loading comparison</p>;

  const rows = buildComparisonMatrix(shown);
  const clamp = (i: number) => Math.max(0, Math.min(i, shown.length - 1));
  const leftEntry = shown[clamp(left)];
  const rightEntry = shown[clamp(right === left ? (left + 1) % shown.length : right)];

  return (
    <section aria-label="Batch comparison" className="page">
      <div className="run-title">
        <a href="#/batches" className="muted">
          Comparisons
        </a>
        <span className="muted" aria-hidden="true">
          /
        </span>
        <h1>{scenario}</h1>
        <span className="muted mono">batch {batchId.slice(0, 8)}</span>
      </div>

      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: allow keyboard scrolling of wide batches */}
      <section className="card table-wrap matrix-scroll" aria-label="Agent metrics" tabIndex={0}>
        <table className="matrix">
          <thead>
            <tr>
              <th />
              {shown.map((e) => (
                <th key={e.run.id}>
                  <a href={runHref(e.run.id)} className="run-agent">
                    <AgentTile agent={e.run.agent} />
                    {e.run.agent}
                  </a>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label}>
                <th>{row.label}</th>
                {row.cells.map((cell, i) => (
                  <td
                    key={shown[i]?.run.id ?? i}
                    className={
                      cell.tone === "best" ? "cell-best" : cell.tone === "worst" ? "cell-worst" : ""
                    }
                  >
                    {cell.badge ? (
                      <span className={`status status-${cell.badge}`}>{cell.text}</span>
                    ) : (
                      cell.text
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <h2>Side by side</h2>
      <div className="toolbar">
        {(
          [
            ["left", left, setLeft],
            ["right", right, setRight],
          ] as const
        ).map(([side, value, set]) => (
          <select
            key={side}
            aria-label={`${side} agent`}
            value={value}
            onChange={(e) => set(Number(e.target.value))}
          >
            {shown.map((e, i) => (
              <option key={e.run.id} value={i}>
                {e.run.agent}
              </option>
            ))}
          </select>
        ))}
      </div>
      <div className="compare-grid">
        {leftEntry && <Inspector entry={leftEntry} live={live} />}
        {rightEntry && <Inspector entry={rightEntry} live={live} />}
      </div>
    </section>
  );
}
