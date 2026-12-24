import type { RunAnchor, StoredRunStatus } from "@tracecage/core";
import { useEffect, useMemo, useState } from "react";
import type { RunWithSummary } from "../shared/api-types.js";
import { Metrics } from "./Metrics.js";
import { api } from "./api.js";
import { AgentTile, Segmented, StatusText } from "./components.js";
import { runHref } from "./hooks.js";
import { mergeRunPage, shortId } from "./lib/runs.js";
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
  const [anchor, setAnchor] = useState<RunAnchor | null>(null);
  const [pageData, setPageData] = useState<{
    key: string;
    page: number;
    runs: RunWithSummary[];
    total: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Agent lives in the URL hash; reset to live page 1 when it changes.
  const [shownAgent, setShownAgent] = useState(agent);
  if (agent !== shownAgent) {
    setShownAgent(agent);
    setPage(0);
    setAnchor(null);
  }

  const q = search.trim();
  const anchorStartedAt = page > 0 ? anchor?.startedAt : undefined;
  const anchorId = page > 0 ? anchor?.id : undefined;
  const requestKey = JSON.stringify([
    agent ?? "",
    status,
    q,
    page,
    anchorStartedAt ?? null,
    anchorId ?? null,
  ]);

  useEffect(() => {
    let cancelled = false;
    api
      .listRuns({
        agent,
        status: status || undefined,
        q: q || undefined,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
        beforeStartedAt: anchorStartedAt,
        beforeId: anchorId,
      })
      .then((r) => {
        if (!cancelled) {
          setPageData({ key: requestKey, page, runs: r.runs, total: r.total });
          setError(null);
        }
      })
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [agent, status, q, page, anchorStartedAt, anchorId, requestKey]);

  const displayedPage = pageData?.page ?? page;
  const loading = pageData?.key !== requestKey;

  const { runs, summaries, total, newerLiveCount } = useMemo(
    () =>
      mergeRunPage({
        page: displayedPage,
        pageSize: PAGE_SIZE,
        serverRuns: pageData?.runs ?? [],
        serverTotal: pageData?.total ?? 0,
        liveRuns: live.runs,
        liveSummaries: live.summaries,
        query: { agent, status, search: q },
        anchor,
      }),
    [displayedPage, pageData, live.runs, live.summaries, agent, status, q, anchor],
  );

  const filtered = Boolean(agent || status || q);
  const first = displayedPage * PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const goToPage = (target: number) => {
    const clamped = Math.max(0, Math.min(target, totalPages - 1));
    if (clamped === 0) {
      setAnchor(null);
      setPage(0);
      return;
    }
    if (page === 0 && !anchor && runs[0]) {
      setAnchor({ startedAt: runs[0].startedAt, id: runs[0].id });
    }
    setPage(clamped);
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
            setAnchor(null);
          }}
        />
        <Segmented
          label="Status"
          value={status}
          options={STATUSES}
          onChange={(value) => {
            setStatus(value);
            setPage(0);
            setAnchor(null);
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
              setAnchor(null);
              window.location.hash = "#/";
            }}
          >
            Clear filters
          </button>
        )}
      </div>

      {!filtered && page === 0 && <Metrics live={live} />}

      {error && (
        <div role="alert" className="notice notice-error">
          <strong>Runs could not be loaded</strong>
          <span className="mono">{error}</span>
        </div>
      )}

      {pageData !== null && runs.length === 0 ? (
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
        <div className="card table-wrap" aria-busy={loading}>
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
                <th className="num wide-only">Errors</th>
                <th className="num wide-only">Avg latency</th>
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
                    <td className="mono num wide-only">{summary?.invocationCount ?? "—"}</td>
                    <td
                      className={`mono num wide-only ${summary?.errorCount ? "error-text" : "muted"}`}
                    >
                      {summary?.errorCount ?? "—"}
                    </td>
                    <td className="mono num wide-only">{formatMs(summary?.avgLatencyMs)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {pageData !== null && (total > PAGE_SIZE || displayedPage > 0) && (
        <div className="toolbar" aria-label="Pagination">
          <span className="mono muted">
            {total === 0 ? 0 : Math.min(first + 1, total)}–{Math.min(first + PAGE_SIZE, total)} of{" "}
            {total} · Page {displayedPage + 1} of {totalPages}
          </span>
          {displayedPage > 0 && newerLiveCount > 0 && (
            <button type="button" className="button button-quiet" onClick={() => goToPage(0)}>
              {newerLiveCount} new — back to page 1
            </button>
          )}
          <button
            type="button"
            className="button push"
            disabled={page === 0}
            onClick={() => goToPage(0)}
          >
            First
          </button>
          <button
            type="button"
            className="button"
            disabled={page === 0}
            onClick={() => goToPage(page - 1)}
          >
            Previous
          </button>
          <button
            type="button"
            className="button"
            disabled={first + PAGE_SIZE >= total}
            onClick={() => goToPage(page + 1)}
          >
            Next
          </button>
          <button
            type="button"
            className="button"
            disabled={page >= totalPages - 1}
            onClick={() => goToPage(totalPages - 1)}
          >
            Last
          </button>
        </div>
      )}
    </section>
  );
}
