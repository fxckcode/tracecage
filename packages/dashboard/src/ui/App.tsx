import { BatchDetail, BatchesList } from "./Batches.js";
import { CallsList } from "./CallsList.js";
import { RunDetail } from "./RunDetail.js";
import { RunsList } from "./RunsList.js";
import { Sidebar } from "./Sidebar.js";
import { useHashRoute, useLiveEvents } from "./hooks.js";

export function App() {
  const { state, connection } = useLiveEvents();
  const route = useHashRoute();

  return (
    <div className="shell">
      <Sidebar route={route} live={state} connection={connection} />
      <main>
        {route.name === "run" ? (
          <RunDetail key={route.id} runId={route.id} initialSpan={route.span} live={state} />
        ) : route.name === "calls" ? (
          <CallsList server={route.server} tool={route.tool} live={state} />
        ) : route.name === "batches" ? (
          <BatchesList live={state} />
        ) : route.name === "batch" ? (
          <BatchDetail key={route.id} batchId={route.id} live={state} />
        ) : (
          <RunsList agent={route.agent} live={state} />
        )}
      </main>
    </div>
  );
}
