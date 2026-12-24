import type { StoredRunStatus, TraceStats } from "@tracecage/core";
import { type ReactNode, useMemo, useState } from "react";
import { api } from "./api.js";
import { AgentTile, Segmented } from "./components.js";
import { useLiveQuery } from "./hooks.js";
import { ACTIVITY_ORDER, buildActivity } from "./lib/activity.js";
import { type UiState, formatMs, latencyBarWidth } from "./lib/state.js";

const DOT_ROW_PX = 8;
const STATUS_NAMES: Record<StoredRunStatus, string> = {
  success: "Success",
  no_mcp_called: "No MCP Called",
  error: "Error",
  running: "Running",
};
const STATUS_TONES: Record<StoredRunStatus, string> = {
  success: "success",
  no_mcp_called: "warn",
  error: "error",
  running: "running",
};

function Metric({ label, value, note }: { label: string; value: ReactNode; note?: ReactNode }) {
  return (
    <div className="card metric">
      <dt>{label}</dt>
      <dd>
        {value} {note && <small className="mono muted">{note}</small>}
      </dd>
    </div>
  );
}

function Activity({ stats, days }: { stats: TraceStats; days: number }) {
  const activity = buildActivity(stats.days, days);
  const every = Math.ceil(days / 7);
  return (
    <section className="card activity" aria-label="Runs per day">
      <header>
        <h2>Runs per day</h2>
        <span className="legend">
          {ACTIVITY_ORDER.map((status) => (
            <span key={status} className={`status status-${STATUS_TONES[status]}`}>
              {STATUS_NAMES[status]}
            </span>
          ))}
        </span>
      </header>
      <ol className="columns">
        {activity.days.map((day, i) => (
          <li key={day.day} title={`${day.label}: ${day.total} runs`}>
            <span className="column">
              {ACTIVITY_ORDER.map((status) => (
                <i
                  key={status}
                  className={`dots dots-${STATUS_TONES[status]}`}
                  style={{ height: day.rows[status] * DOT_ROW_PX }}
                />
              ))}
            </span>
            <span className="mono muted" aria-hidden="true">
              {i % every === 0 ? day.label : ""}
            </span>
            <span className="sr-only">
              {day.label}: {day.total} runs
            </span>
          </li>
        ))}
      </ol>
      {activity.runsPerRow > 1 && (
        <p className="muted">One row of dots is up to {activity.runsPerRow} runs.</p>
      )}
    </section>
  );
}

export function Metrics({ live }: { live: UiState }) {
  const [range, setRange] = useState<"7" | "30">("7");
  const days = Number(range);
  // Calls arrive while their run is still going, so either kind of update reloads.
  const changed = useMemo(() => [live.runs, live.invocations], [live.runs, live.invocations]);
  const { data: stats, error } = useLiveQuery(range, () => api.getStats(days), changed);
  if (!stats) return error ? <p className="error-text">Metrics could not be loaded.</p> : null;

  const total = ACTIVITY_ORDER.reduce((sum, status) => sum + stats.runs[status], 0);
  const finished = total - stats.runs.running;
  const maxAvg = Math.max(0, ...stats.agents.map((a) => a.avgLatencyMs ?? 0));
  return (
    <section aria-label="Metrics" className="metrics">
      <div className="toolbar">
        <h2>Last {days} days</h2>
        <Segmented
          label="Metrics range"
          value={range}
          onChange={setRange}
          options={[
            { value: "7", label: "7 days" },
            { value: "30", label: "30 days" },
          ]}
        />
      </div>
      <dl className="metric-grid">
        <Metric
          label="Runs"
          value={total}
          note={stats.runs.running > 0 && `${stats.runs.running} running`}
        />
        <Metric
          label="Finished as Success"
          value={finished > 0 ? `${Math.round((stats.runs.success / finished) * 100)}%` : "—"}
          note={finished > 0 && `${stats.runs.success} of ${finished}`}
        />
        <Metric label="Tool calls" value={stats.calls.calls} />
        <Metric
          label="Failed calls"
          value={
            <span className={stats.calls.errors > 0 ? "error-text" : undefined}>
              {stats.calls.errors}
            </span>
          }
          note={stats.calls.calls > 0 && `of ${stats.calls.calls}`}
        />
        <Metric
          label="Avg tool latency"
          value={formatMs(stats.calls.avgLatencyMs)}
          note={stats.calls.calls > 0 && `p95 ${formatMs(stats.calls.p95LatencyMs)}`}
        />
      </dl>
      <div className="metric-charts">
        <Activity stats={stats} days={days} />
        <section className="card" aria-label="Tool latency by agent">
          <header>
            <h2>Tool latency by agent</h2>
            <span className="muted">avg</span>
          </header>
          {stats.agents.length === 0 ? (
            <p className="card-note">No tool calls in this range.</p>
          ) : (
            <ul className="agent-latency">
              {stats.agents.map((a) => (
                <li key={a.agent} title={`p95 ${formatMs(a.p95LatencyMs)}, ${a.calls} calls`}>
                  <AgentTile agent={a.agent} />
                  <span className="ellipsis">{a.agent}</span>
                  <span className="meter">
                    <i style={{ width: `${latencyBarWidth(a.avgLatencyMs ?? 0, maxAvg)}%` }} />
                  </span>
                  <span className="mono num">{formatMs(a.avgLatencyMs)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </section>
  );
}
