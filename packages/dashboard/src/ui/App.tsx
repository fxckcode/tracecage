import { BatchDetail, BatchesList } from "./Batches.js";
import { RunDetail } from "./RunDetail.js";
import { RunsList } from "./RunsList.js";
import { useHashRoute, useLiveEvents } from "./hooks.js";

export function App() {
  const { state, connection } = useLiveEvents();
  const route = useHashRoute();

  return (
    <div className="shell">
      <header className="topbar">
        <a href="#/" className="brand">
          TraceCage
        </a>
        <nav>
          <a href="#/">Runs</a>
          <a href="#/batches">Comparisons</a>
        </nav>
        <output className={`conn conn-${connection}`} aria-label={`connection: ${connection}`}>
          {connection}
        </output>
      </header>
      <main>
        {route.name === "run" ? (
          <RunDetail runId={route.id} live={state} />
        ) : route.name === "batches" ? (
          <BatchesList />
        ) : route.name === "batch" ? (
          <BatchDetail batchId={route.id} live={state} />
        ) : (
          <RunsList live={state} />
        )}
      </main>
    </div>
  );
}
