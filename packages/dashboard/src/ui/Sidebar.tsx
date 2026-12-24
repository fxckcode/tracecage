import type { Run } from "@tracecage/core";
import { useEffect, useMemo, useState } from "react";
import { api } from "./api.js";
import { AgentTile, Icon, StatusText } from "./components.js";
import type { ConnectionState, Route } from "./hooks.js";
import { latestRunByAgent } from "./lib/runs.js";
import type { UiState } from "./lib/state.js";

function Brand() {
  return (
    <a href="#/" className="brand">
      <svg viewBox="0 0 64 64" width="24" height="24" fill="none" aria-hidden="true">
        <path
          d="M54 20V14L46 6H16L6 16V48L16 58H46L54 50V44"
          stroke="currentColor"
          strokeWidth="8"
        />
        <path d="M22 39H29L36 32H55" stroke="currentColor" strokeWidth="7" />
        <path d="M17 32h14v14H17zM49 26h12v12H49z" fill="currentColor" />
      </svg>
      <span>TraceCage</span>
    </a>
  );
}

export function Sidebar({
  route,
  live,
  connection,
}: {
  route: Route;
  live: UiState;
  connection: ConnectionState;
}) {
  const [runs, setRuns] = useState<Run[]>([]);

  useEffect(() => {
    let cancelled = false;
    // The main view reports API errors; without data this group just stays hidden.
    api
      .listRuns()
      .then((r) => !cancelled && setRuns(r.runs.map((x) => x.run)))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const agents = useMemo(() => latestRunByAgent([...runs, ...live.runs]), [runs, live.runs]);
  const activeAgent = route.name === "runs" ? route.agent : undefined;
  const onRuns = (route.name === "runs" && !activeAgent) || route.name === "run";
  const onBatches = route.name === "batches" || route.name === "batch";

  return (
    <aside className="sidebar">
      <Brand />
      <nav aria-label="Main">
        <p className="side-title">Tracing</p>
        <a href="#/" className="side-link" aria-current={onRuns ? "page" : undefined}>
          <Icon name="runs" />
          Runs
        </a>
        <a href="#/batches" className="side-link" aria-current={onBatches ? "page" : undefined}>
          <Icon name="compare" />
          Comparisons
        </a>
      </nav>
      {agents.length > 0 && (
        <nav aria-label="Agents" className="side-agents">
          <p className="side-title">Agents</p>
          {agents.map((run) => (
            <a
              key={run.agent}
              href={activeAgent === run.agent ? "#/" : `#/?agent=${encodeURIComponent(run.agent)}`}
              className="side-link"
              aria-current={activeAgent === run.agent ? "page" : undefined}
              title={`Last run: ${run.scenarioName}`}
            >
              <AgentTile agent={run.agent} />
              <span className="ellipsis">{run.agent}</span>
              <StatusText run={run} short />
            </a>
          ))}
        </nav>
      )}
      {connection === "reconnecting" && (
        <output className="status status-warn side-conn">Reconnecting, data may be stale</output>
      )}
    </aside>
  );
}
