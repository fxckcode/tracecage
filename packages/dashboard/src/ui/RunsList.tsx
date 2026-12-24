import type { StoredRunStatus } from "@tracecage/core";
import { useMemo, useState } from "react";
import { Metrics } from "./Metrics.js";
import { Pager } from "./Pager.js";
import { api } from "./api.js";
import { AgentTile, Segmented, StatusText } from "./components.js";
import { runHref, useLiveQuery } from "./hooks.js";
import { applyLiveRuns, shortId } from "./lib/runs.js";
import { formatDuration, formatMs, formatStarted } from "./lib/state.js";
import type { UiState } from "./lib/state.js";

const PAGE_SIZE = 50;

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
  const [page, setPage] = useState(0);
  // Newest start time when the first page was left; later pages ignore runs started after it.
  const [until, setUntil] = useState<number>();

  // The agent lives in the address, so a change there also returns to page one.
  const [shownAgent, setShownAgent] = useState(agent);
  if (agent !== shownAgent) {
    setShownAgent(agent);
    setPage(0);
  }

  const q = search.trim();
  const filters = {
    agent,
    status,
    q,
    until: page > 0 ? until : undefined,
    limit: PAGE_SIZE,
    offset: page * PAGE_SIZE,
  };
  // Only the first page reloads on live updates; later pages update their rows in place.
  // Every page reloads after a reconnect, which may have missed changes.
  const liveRuns = page === 0 ? live.runs : null;
  const changed = useMemo(() => [liveRuns, live.reconnects], [liveRuns, live.reconnects]);
  const { data, error } = useLiveQuery(
    JSON.stringify(filters),
    () => api.listRuns(filters),
    changed,
  );

  const rows = applyLiveRuns(data?.runs ?? [], live.runs, live.summaries);
  const runs = rows.map((row) => row.run);
  const summaries = Object.fromEntries(rows.map((row) => [row.run.id, row.summary]));
  const filtered = Boolean(agent || status || q);

  const goTo = (next: number) => {
    if (page === 0) setUntil(data?.runs[0]?.run.startedAt);
    setPage(next);
  };

  return (
    <section aria-label="Runs" className="page">
      <div className="toolbar">
        <h1>Runs</h1>
        <input
          type="search"
          aria-label="Search runs"
          placeholder="Search scenario, agent or ID"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(0);
          }}
        />
        <Segmented
          label="Status"
          value={status}
          options={STATUSES}
          onChange={(value) => {
            setStatus(value);
            setPage(0);
          }}
        />
        {filtered && (
          <button
            type="button"
            className="button button-quiet"
            onClick={() => {
              setStatus("");
              setSearch("");
              setPage(0);
              window.location.hash = "#/";
            }}
          >
            Clear filters
          </button>
        )}
      </div>

      {!filtered && <Metrics live={live} />}

      {error && (
        <div role="alert" className="notice notice-error">
          <strong>Runs could not be loaded</strong>
          <span className="mono">{error}</span>
        </div>
      )}

      {data && runs.length === 0 ? (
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
          <table>
            <thead>
              <tr>
                <th>Status</th>
                <th>Scenario</th>
                <th>Agent</th>
                <th className="wide-only">Run ID</th>
                <th>Started</th>
                <th className="num">Duration</th>
                <th className="num wide-only">MCP requests</th>
                <th className="num wide-only">Tool calls</th>
                <th className="num wide-only">Failed tools</th>
                <th className="num wide-only">Avg tool latency</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => {
                const summary = summaries[run.id];
                return (
                  <tr key={run.id}>
                    <td>
                      <StatusText run={run} />
                    </td>
                    <td>
                      <a href={runHref(run.id)} className="row-link">
                        {run.scenarioName}
                      </a>
                    </td>
                    <td>
                      <span className="run-agent">
                        <AgentTile agent={run.agent} />
                        {run.agent}
                      </span>
                    </td>
                    <td className="mono muted wide-only" title={run.id}>
                      {shortId(run.id)}
                    </td>
                    <td className="mono">{formatStarted(run.startedAt)}</td>
                    <td className="mono num">{formatDuration(run.startedAt, run.finishedAt)}</td>
                    <td className="mono num wide-only">{summary?.protocolRequestCount ?? "—"}</td>
                    <td className="mono num wide-only">{summary?.toolCallCount ?? "—"}</td>
                    <td
                      className={`mono num wide-only ${summary?.failedToolCallCount ? "error-text" : "muted"}`}
                    >
                      {summary?.failedToolCallCount ?? "—"}
                    </td>
                    <td className="mono num wide-only">{formatMs(summary?.avgToolLatencyMs)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {data && <Pager page={page} pageSize={PAGE_SIZE} total={data.total} onPage={goTo} />}
    </section>
  );
}
