import type { Run, StoredInvocation } from "@tracecage/core";
import { useEffect, useState } from "react";
import { api } from "./api.js";
import { AgentTile } from "./components.js";
import { runHref } from "./hooks.js";
import { formatMs } from "./lib/state.js";
import { matchingCall } from "./lib/trace.js";

interface Peer {
  run: Run;
  match: StoredInvocation | null;
}

/** The same tool call as made by the other agents of the batch. */
export function SameCall({
  inv,
  run,
  siblings,
}: {
  inv: StoredInvocation;
  run: Run;
  siblings: StoredInvocation[];
}) {
  const [peers, setPeers] = useState<Peer[]>([]);
  const { batchId } = run;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the parent remounts this per call
  useEffect(() => {
    if (!batchId || inv.method !== "tools/call") return;
    let cancelled = false;
    api
      .getBatch(batchId)
      .then(({ entries }) =>
        Promise.all(
          entries
            .filter((entry) => entry.run.id !== run.id)
            .map(async (entry) => {
              const { invocations } = await api.listInvocations(entry.run.id);
              return { run: entry.run, match: matchingCall(inv, siblings, invocations) };
            }),
        ),
      )
      .then((found) => !cancelled && setPeers(found))
      // Extra context only: the call itself is already on screen.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [batchId, run.id, inv.id]);

  if (peers.length === 0) return null;
  return (
    <section className="card">
      <header>
        <h3>Same call in this batch</h3>
      </header>
      <ul className="peer-list">
        {peers.map(({ run: peer, match }) => (
          <li key={peer.id}>
            <a href={runHref(peer.id, match ? `inv-${match.id}` : undefined)}>
              <AgentTile agent={peer.agent} />
              <span>{peer.agent}</span>
              {match ? (
                <>
                  <span className={`status status-${match.status === "ok" ? "success" : "error"}`}>
                    {match.status === "ok" ? "OK" : "Error"}
                  </span>
                  <span className="mono push">{formatMs(match.latencyMs)}</span>
                </>
              ) : (
                <span className="status status-warn">
                  {peer.status === "running" ? "Still running" : "Did not make this call"}
                </span>
              )}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
