import type { Run, StoredRunStatus } from "@tracecage/core";
import { useEffect, useMemo, useState } from "react";
import { api } from "./api.js";
import { listRoles } from "./components.js";
import { statusBadge } from "./lib/badges.js";
import { formatDuration, formatTimestamp } from "./lib/state.js";
import type { UiState } from "./lib/state.js";

export function Badge({ run }: { run: Pick<Run, "status" | "errorClass"> }) {
  const { label, tone } = statusBadge(run);
  return <span className={`badge badge-${tone}`}>{label}</span>;
}

const AGENTS = ["claude", "codex", "opencode", "agy"];
const STATUSES: { value: StoredRunStatus | ""; label: string }[] = [
  { value: "", label: "All statuses" },
  { value: "running", label: "Running" },
  { value: "success", label: "Success" },
  { value: "error", label: "Error" },
  { value: "no_mcp_called", label: "No MCP Called" },
];

export function RunsList({ live }: { live: UiState }) {
  const [agent, setAgent] = useState("");
  const [status, setStatus] = useState<StoredRunStatus | "">("");
  const [serverRuns, setServerRuns] = useState<
    { run: Run; summary: import("@tracecage/core").RunSummary }[] | null
  >(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listRuns({ agent: agent || undefined, status: status || undefined })
      .then((r) => {
        if (!cancelled) {
          setServerRuns(r.runs);
          setError(null);
        }
      })
      .catch((e) => !cancelled && setError(String(e)));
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
    return out;
  }, [serverRuns, live.runs]);

  const summaries = useMemo(() => {
    const map = Object.fromEntries((serverRuns ?? []).map((r) => [r.run.id, r.summary]));
    return { ...map, ...live.summaries };
  }, [serverRuns, live.summaries]);

  return (
    <section aria-label="Runs">
      <div className="toolbar">
        <select
          aria-label="Filter by agent"
          value={agent}
          onChange={(e) => setAgent(e.target.value)}
        >
          <option value="">All agents</option>
          {AGENTS.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by status"
          value={status}
          onChange={(e) => setStatus(e.target.value as StoredRunStatus | "")}
        >
          {STATUSES.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
      </div>

      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}

      <table role={listRoles.table} className="runs-table">
        <thead role={listRoles.group}>
          <tr role={listRoles.row}>
            <th role={listRoles.header}>Agent</th>
            <th role={listRoles.header}>Scenario</th>
            <th role={listRoles.header}>Status</th>
            <th role={listRoles.header}>Started</th>
            <th role={listRoles.header}>Duration</th>
            <th role={listRoles.header} className="num">
              Calls
            </th>
            <th role={listRoles.header} className="num">
              Errors
            </th>
          </tr>
        </thead>
        <tbody role={listRoles.group}>
          {runs.map((run) => (
            <tr role={listRoles.row} key={run.id}>
              <td role={listRoles.cell} data-label="Agent">
                <a href={`#/runs/${encodeURIComponent(run.id)}`}>{run.agent}</a>
                {run.batchId && (
                  <>
                    {" "}
                    <a
                      href={`#/batches/${encodeURIComponent(run.batchId)}`}
                      className="batch-link"
                      title="batch comparison"
                    >
                      ⧉
                    </a>
                  </>
                )}
              </td>
              <td role={listRoles.cell} data-label="Scenario">
                {run.scenarioName}
              </td>
              <td role={listRoles.cell} data-label="Status">
                <Badge run={run} />
              </td>
              <td role={listRoles.cell} data-label="Started">
                {formatTimestamp(run.startedAt)}
              </td>
              <td role={listRoles.cell} data-label="Duration">
                {formatDuration(run.startedAt, run.finishedAt)}
              </td>
              <td role={listRoles.cell} data-label="Calls" className="num">
                {summaries[run.id]?.invocationCount ?? "—"}
              </td>
              <td role={listRoles.cell} data-label="Errors" className="num">
                {summaries[run.id]?.errorCount ?? "—"}
              </td>
            </tr>
          ))}
          {runs.length === 0 && (
            <tr role={listRoles.row}>
              <td role={listRoles.cell} colSpan={7} className="empty">
                No runs yet — execute `tracecage run` or `bun scripts/seed.ts`.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}
