import type { Run, StoredInvocation } from "@tracecage/core";
import { useEffect, useState } from "react";
import { api } from "./api.js";
import { AgentTile } from "./components.js";
import { runHref } from "./hooks.js";
import { SameCallController, type SameCallViewState } from "./lib/comparison-live.js";
import { type UiState, formatMs } from "./lib/state.js";

export function SameCallView({ state }: { state: SameCallViewState }) {
  if (state.peers.length === 0 && !state.batchError) return null;
  return (
    <section className="card">
      <header>
        <h3>Same call in this batch</h3>
      </header>
      {state.batchError && (
        <p role="alert" className="card-note error-text">
          Could not load batch peers: {state.batchError}
        </p>
      )}
      {state.peers.length > 0 && (
        <ul className="peer-list">
          {state.peers.map(({ run: peer, state: peerState }) => (
            <li key={peer.id}>
              <a
                href={runHref(
                  peer.id,
                  peerState.kind === "matched" ? `inv-${peerState.match.id}` : undefined,
                )}
              >
                <AgentTile agent={peer.agent} />
                <span>{peer.agent}</span>
                {peerState.kind === "matched" ? (
                  <>
                    <span
                      className={`status status-${peerState.match.status === "ok" ? "success" : "error"}`}
                    >
                      {peerState.match.status === "ok" ? "OK" : "Error"}
                    </span>
                    <span className="mono push">{formatMs(peerState.match.latencyMs)}</span>
                  </>
                ) : peerState.kind === "error" ? (
                  <span role="alert" className="status status-error" title={peerState.error}>
                    Could not load calls
                  </span>
                ) : peerState.kind === "loading" ? (
                  <span className="status status-running">Loading</span>
                ) : (
                  <span className="status status-warn">
                    {peerState.kind === "running" ? "Still running" : "Did not make this call"}
                  </span>
                )}
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const EMPTY_SAME_CALL_STATE: SameCallViewState = { peers: [], batchError: null };

/** The same tool call as made by the other agents of the batch. */
export function SameCall({
  inv,
  run,
  siblings,
  live,
}: {
  inv: StoredInvocation;
  run: Run;
  siblings: StoredInvocation[];
  live: UiState;
}) {
  const [, setVersion] = useState(0);
  const [controller, setController] = useState<SameCallController | null>(null);
  const { batchId } = run;

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset peer state when switching calls
  useEffect(() => {
    if (!batchId || inv.method !== "tools/call") {
      setController(null);
      return;
    }
    const next = new SameCallController(batchId, run.id, inv, api, () => setVersion((v) => v + 1));
    setController(next);
    return () => {
      next.dispose();
    };
  }, [batchId, run.id, inv.id, inv.method]);

  useEffect(() => {
    controller?.sync(live);
  }, [controller, live]);

  const state = controller ? controller.getSnapshot(live, siblings) : EMPTY_SAME_CALL_STATE;
  return <SameCallView state={state} />;
}
