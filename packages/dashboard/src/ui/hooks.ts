import { useEffect, useReducer, useRef, useState } from "react";
import type { SseEventName } from "../shared/api-types.js";
import { type LiveEvent, type UiState, applySseEvent, emptyUiState } from "./lib/state.js";

export type ConnectionState = "connecting" | "live" | "reconnecting";

const SSE_DATA_EVENTS: Exclude<SseEventName, "ready">[] = [
  "run.updated",
  "invocation.created",
  "run_event.created",
];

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
    let disconnected = false;
    source.onopen = () => setConnection("live");
    source.onerror = () => {
      disconnected = true;
      setConnection("reconnecting");
    };
    source.addEventListener("ready", (message) => {
      const data = JSON.parse((message as MessageEvent).data);
      dispatch({ event: "ready", data, reconnected: disconnected });
      disconnected = false;
    });
    for (const name of SSE_DATA_EVENTS) {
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
  | { name: "calls"; server?: string; tool?: string }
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
  if (hash.startsWith("#/calls")) {
    const server = query.get("server");
    const tool = query.get("tool");
    return { name: "calls", ...(server ? { server } : {}), ...(tool ? { tool } : {}) };
  }
  const agent = query.get("agent");
  return agent ? { name: "runs", agent } : { name: "runs" };
}

export function runHref(id: string, span?: string): string {
  const base = `#/runs/${encodeURIComponent(id)}`;
  return span ? `${base}?span=${encodeURIComponent(span)}` : base;
}

export function callsHref(filters: { server?: string; tool?: string } = {}): string {
  const params = new URLSearchParams();
  if (filters.server) params.set("server", filters.server);
  if (filters.tool) params.set("tool", filters.tool);
  const query = params.toString();
  return query ? `#/calls?${query}` : "#/calls";
}

const REFRESH_MS = 1000;

/**
 * Loads `key` and reloads it, at most once per second, whenever `signal` changes. Aggregates
 * cannot be patched from single SSE events, so live updates only say when to ask again.
 */
export function useLiveQuery<T>(
  key: string,
  load: () => Promise<T>,
  signal: unknown,
): { data: T | null; error: string | null } {
  const [state, setState] = useState<{ data: T | null; error: string | null }>({
    data: null,
    error: null,
  });
  const loadRef = useRef(load);
  loadRef.current = load;
  const last = useRef({ key: "", at: 0 });

  // biome-ignore lint/correctness/useExhaustiveDependencies: key and signal decide when to reload
  useEffect(() => {
    let cancelled = false;
    const wait = last.current.key === key ? last.current.at + REFRESH_MS - Date.now() : 0;
    const timer = setTimeout(
      () => {
        last.current = { key, at: Date.now() };
        loadRef
          .current()
          .then((data) => !cancelled && setState({ data, error: null }))
          .catch((e) => {
            // Keep the last good data on screen and report the failure next to it.
            if (!cancelled)
              setState((s) => ({ ...s, error: e instanceof Error ? e.message : String(e) }));
          });
      },
      Math.max(0, wait),
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key, signal]);
  return state;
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
