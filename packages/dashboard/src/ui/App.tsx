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
        <output className={`conn conn-${connection}`} aria-label={`connection: ${connection}`}>
          {connection}
        </output>
      </header>
      <main>
        {route.name === "runs" ? (
          <RunsList live={state} />
        ) : (
          <RunDetail runId={route.id} live={state} />
        )}
      </main>
    </div>
  );
}
