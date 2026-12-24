import type { Run, RunSummary, StoredRunStatus } from "@tracecage/core";
import { useEffect, useMemo, useState } from "react";
import { api } from "./api.js";
import { AgentTile, Segmented, StatusText, listRoles } from "./components.js";
import { runHref } from "./hooks.js";
import { filterRuns, shortId } from "./lib/runs.js";
import { formatDuration, formatMs, formatTimestamp } from "./lib/state.js";
import type { UiState } from "./lib/state.js";

const STATUSES: { value: StoredRunStatus | ""; label: string }[] = [
  { value: "", label: "All" },
  { value: "running", label: "Running" },
  { value: "success", label: "Success" },
  { value: "error", label: "Error" },
  { value: "no_mcp_called", label: "No MCP Called" },
];

export function RunsList({ agent, live }: { agent?: string; live: UiState }) {
  const [status, setStatus] = useState<StoredRunStatus | "">("");
  const [search, setSearch] = useState("");
  const [serverRuns, setServerRuns] = useState<{ run: Run; summary: RunSummary }[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listRuns({ agent, status: status || undefined })
      .then((r) => {
        if (!cancelled) {
          setServerRuns(r.runs);
          setError(null);
        }
      })
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [agent, status]);

  // Merge server-fetched rows with live updates (live wins by recency of update).
  const runs = useMemo(() => {
    const merged = new Map((serverRuns ?? []).map((r) => [r.run.id, r.run]));
    for (const r of live.runs) {
      const existing = merged.get(r.id);
      if (!existing || r.updatedAt >= existing.updatedAt) merged.set(r.id, r);
    }
    const out = [...merged.values()];
    out.sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
    return filterRuns(out, { agent, status, search });
  }, [serverRuns, live.runs, agent, status, search]);

  const summaries = useMemo(() => {
    const map = Object.fromEntries((serverRuns ?? []).map((r) => [r.run.id, r.summary]));
    return { ...map, ...live.summaries };
  }, [serverRuns, live.summaries]);

  const filtered = Boolean(agent || status || search.trim());

  return (
    <section aria-label="Runs" className="page">
      <div className="toolbar">
        <h1>Runs</h1>
        <input
          type="search"
          aria-label="Search runs"
          placeholder="Search scenario, agent or ID"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Segmented label="Status" value={status} options={STATUSES} onChange={setStatus} />
        {filtered && (
          <button
            type="button"
            className="button button-quiet"
            onClick={() => {
              setStatus("");
              setSearch("");
              window.location.hash = "#/";
            }}
          >
            Clear filters
          </button>
        )}
      </div>

      {error && (
        <div role="alert" className="notice notice-error">
          <strong>Runs could not be loaded</strong>
          <span className="mono">{error}</span>
        </div>
      )}

      {serverRuns !== null && runs.length === 0 ? (
        <div className="blank card">
          {filtered ? (
            <h2>No matching runs</h2>
          ) : (
            <>
              <h2>No runs yet</h2>
              <p className="muted">Start a scenario from the CLI.</p>
              <code>bun run tracecage run --config fixtures/tracecage.yaml</code>
            </>
          )}
        </div>
      ) : (
        <div className="card table-wrap">
          <table role={listRoles.table} className="runs-table">
            <thead role={listRoles.group}>
              <tr role={listRoles.row}>
                <th role={listRoles.header}>Status</th>
                <th role={listRoles.header}>Scenario</th>
                <th role={listRoles.header}>Agent</th>
                <th role={listRoles.header}>Run ID</th>
                <th role={listRoles.header}>Started</th>
                <th role={listRoles.header} className="num">
                  Duration
                </th>
                <th role={listRoles.header} className="num">
                  MCP requests
                </th>
                <th role={listRoles.header} className="num">
                  Errors
                </th>
                <th role={listRoles.header} className="num">
                  Avg latency
                </th>
              </tr>
            </thead>
            <tbody role={listRoles.group}>
              {runs.map((run) => {
                const summary = summaries[run.id];
                return (
                  <tr role={listRoles.row} key={run.id}>
                    <td role={listRoles.cell} data-label="Status">
                      <StatusText run={run} />
                    </td>
                    <td role={listRoles.cell} data-label="Scenario">
                      <a href={runHref(run.id)} className="row-link">
                        {run.scenarioName}
                      </a>
                    </td>
                    <td role={listRoles.cell} data-label="Agent">
                      <span className="run-agent">
                        <AgentTile agent={run.agent} />
                        {run.agent}
                      </span>
                    </td>
                    <td
                      role={listRoles.cell}
                      data-label="Run ID"
                      className="mono muted"
                      title={run.id}
                    >
                      {shortId(run.id)}
                    </td>
                    <td role={listRoles.cell} data-label="Started" className="mono">
                      {formatTimestamp(run.startedAt)}
                    </td>
                    <td role={listRoles.cell} data-label="Duration" className="mono num">
                      {formatDuration(run.startedAt, run.finishedAt)}
                    </td>
                    <td role={listRoles.cell} data-label="MCP requests" className="mono num">
                      {summary?.invocationCount ?? "—"}
                    </td>
                    <td
                      role={listRoles.cell}
                      data-label="Errors"
                      className={`mono num ${summary?.errorCount ? "error-text" : "muted"}`}
                    >
                      {summary?.errorCount ?? "—"}
                    </td>
                    <td role={listRoles.cell} data-label="Avg latency" className="mono num">
                      {formatMs(summary?.avgLatencyMs)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
