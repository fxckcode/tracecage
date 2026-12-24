import { useEffect, useReducer, useState } from "react";
import type { SseEventName } from "../shared/api-types.js";
import { type LiveEvent, type UiState, applySseEvent, emptyUiState } from "./lib/state.js";

export type ConnectionState = "connecting" | "live" | "reconnecting";

const SSE_EVENTS: SseEventName[] = ["run.updated", "invocation.created", "run_event.created"];

/**
 * Subscribe to /api/events, feeding every message through the pure
 * applySseEvent reducer. EventSource reconnects automatically; the
 * connection state is exposed for the indicator.
 */
export function useLiveEvents(): { state: UiState; connection: ConnectionState } {
  const [state, dispatch] = useReducer(applySseEvent, emptyUiState);
  const [connection, setConnection] = useState<ConnectionState>("connecting");

  useEffect(() => {
    const source = new EventSource("/api/events");
    source.onopen = () => setConnection("live");
    source.onerror = () => setConnection("reconnecting");
    for (const name of SSE_EVENTS) {
      source.addEventListener(name, (message) => {
        const data = JSON.parse((message as MessageEvent).data);
        dispatch({ event: name, data } as LiveEvent);
      });
    }
    return () => source.close();
  }, []);

  return { state, connection };
}

export type Route =
  | { name: "runs"; agent?: string }
  | { name: "run"; id: string; span?: string }
  | { name: "batches" }
  | { name: "batch"; id: string };

export function parseHash(hash: string): Route {
  const query = new URLSearchParams(hash.split("?")[1] ?? "");
  const b = /^#\/batches\/([^/?]+)/.exec(hash);
  if (b?.[1]) return { name: "batch", id: decodeURIComponent(b[1]) };
  if (hash.startsWith("#/batches")) return { name: "batches" };
  const m = /^#\/runs\/([^/?]+)/.exec(hash);
  if (m?.[1]) {
    const span = query.get("span");
    const id = decodeURIComponent(m[1]);
    return span ? { name: "run", id, span } : { name: "run", id };
  }
  const agent = query.get("agent");
  return agent ? { name: "runs", agent } : { name: "runs" };
}

export function runHref(id: string, span?: string): string {
  const base = `#/runs/${encodeURIComponent(id)}`;
  return span ? `${base}?span=${encodeURIComponent(span)}` : base;
}

export function useHashRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseHash(window.location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}
