import { useEffect, useState } from "react";
import type { BatchEntry } from "../shared/api-types.js";
import { api } from "./api.js";
import { AgentTile, DiffView, InvocationList, StatusText } from "./components.js";
import { runHref, useLiveQuery } from "./hooks.js";
import { buildComparisonMatrix } from "./lib/compare.js";
import {
  BatchComparisonController,
  type BatchViewState,
  type InspectorSnapshot,
} from "./lib/comparison-live.js";
import { type UiState, formatStarted } from "./lib/state.js";

export function BatchesList({ live }: { live: UiState }) {
  const signal = `${live.reconnects}:${live.runs
    .filter((r) => r.batchId)
    .map((r) => `${r.id}@${r.updatedAt}`)
    .join(",")}`;
  const { data, error } = useLiveQuery("batches", () => api.listBatches(), signal);
  const batches = data?.batches ?? null;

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
        <table>
          <thead>
            <tr>
              <th>Batch</th>
              <th>Scenario</th>
              <th>Started</th>
              <th>Agents</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {(batches ?? []).map((b) => (
              <tr key={b.batchId}>
                <td>
                  <a href={`#/batches/${encodeURIComponent(b.batchId)}`} className="mono row-link">
                    {b.batchId.slice(0, 8)}
                  </a>
                </td>
                <td>{b.scenarioName}</td>
                <td>{formatStarted(b.startedAt)}</td>
                <td>
                  <span className="run-agent">
                    {b.agents.map((a) => (
                      <AgentTile key={a} agent={a} />
                    ))}
                    <span className="sr-only">{b.agents.join(", ")}</span>
                  </span>
                </td>
                <td className="muted">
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
              <tr>
                <td colSpan={5} className="empty">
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
function InspectorView({ entry, inspector }: { entry: BatchEntry; inspector: InspectorSnapshot }) {
  const { invocations, diff } = inspector;

  return (
    <div className="card inspector">
      <header>
        <AgentTile agent={entry.run.agent} />
        <h3>{entry.run.agent}</h3>
        <StatusText run={entry.run} />
        <a className="button push" href={runHref(entry.run.id)}>
          Open run
        </a>
      </header>
      {invocations.error && (
        <p role="alert" className="error-text">
          MCP requests could not be loaded: {invocations.error}
        </p>
      )}
      {invocations.error && invocations.data.length === 0 ? null : !invocations.loaded &&
        invocations.data.length === 0 ? (
        <p className="empty">Loading MCP requests…</p>
      ) : (
        <InvocationList invocations={invocations.data} />
      )}
      <h4>Workspace diff</h4>
      {diff.error && (
        <p role="alert" className="error-text">
          Workspace diff could not be loaded: {diff.error}
        </p>
      )}
      {diff.error && !diff.data ? null : !diff.loaded ? (
        <p className="empty">Loading workspace diff…</p>
      ) : (
        <DiffView diff={diff.data} />
      )}
    </div>
  );
}

export function BatchDetailView({
  batchId,
  state,
  onSelectLeft,
  onSelectRight,
}: {
  batchId: string;
  state: BatchViewState;
  onSelectLeft: (runId: string) => void;
  onSelectRight: (runId: string) => void;
}) {
  if (state.error && !state.entries)
    return (
      <section className="blank">
        <h1>The comparison could not be loaded</h1>
        <p role="alert" className="mono error-text">
          {state.error}
        </p>
      </section>
    );
  if (!state.entries) return <p className="blank muted">Loading comparison</p>;

  const shown = state.entries;
  const rows = buildComparisonMatrix(shown);
  const { leftEntry, rightEntry, leftInspector, rightInspector } = state;

  return (
    <section aria-label="Batch comparison" className="page">
      <div className="run-title">
        <a href="#/batches" className="muted">
          Comparisons
        </a>
        <span className="muted" aria-hidden="true">
          /
        </span>
        <h1>{state.scenarioName}</h1>
        <span className="muted mono">batch {batchId.slice(0, 8)}</span>
      </div>

      {state.error && (
        <p role="alert" className="error-text">
          Comparison refresh failed: {state.error}
        </p>
      )}

      <div className="card table-wrap">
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
      </div>

      <h2>Side by side</h2>
      <div className="toolbar">
        <select
          aria-label="left agent"
          value={leftEntry?.run.id ?? ""}
          onChange={(e) => onSelectLeft(e.target.value)}
        >
          {shown.map((e) => (
            <option key={e.run.id} value={e.run.id}>
              {e.run.agent}
            </option>
          ))}
        </select>
        <select
          aria-label="right agent"
          value={rightEntry?.run.id ?? ""}
          disabled={shown.length < 2}
          onChange={(e) => onSelectRight(e.target.value)}
        >
          {shown.length < 2 ? (
            <option value="">Waiting for second agent</option>
          ) : (
            shown.map((e) => (
              <option key={e.run.id} value={e.run.id}>
                {e.run.agent}
              </option>
            ))
          )}
        </select>
      </div>
      <div className="compare-grid">
        {leftEntry && leftInspector && (
          <InspectorView entry={leftEntry} inspector={leftInspector} />
        )}
        {rightEntry && rightInspector && (
          <InspectorView entry={rightEntry} inspector={rightInspector} />
        )}
      </div>
    </section>
  );
}

const LOADING_BATCH_STATE: BatchViewState = {
  scenarioName: "",
  entries: null,
  error: null,
  leftEntry: undefined,
  rightEntry: undefined,
  leftInspector: null,
  rightInspector: null,
};

export function BatchDetail({ batchId, live }: { batchId: string; live: UiState }) {
  const [, setVersion] = useState(0);
  const [controller, setController] = useState<BatchComparisonController | null>(null);

  useEffect(() => {
    const next = new BatchComparisonController(batchId, api, () => setVersion((v) => v + 1));
    setController(next);
    return () => {
      next.dispose();
    };
  }, [batchId]);

  useEffect(() => {
    controller?.sync(live);
  }, [controller, live]);

  const state = controller ? controller.getSnapshot(live) : LOADING_BATCH_STATE;

  return (
    <BatchDetailView
      batchId={batchId}
      state={state}
      onSelectLeft={(runId) => controller?.setLeft(runId, live)}
      onSelectRight={(runId) => controller?.setRight(runId, live)}
    />
  );
}
