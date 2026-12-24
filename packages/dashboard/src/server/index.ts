import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openTraceStore } from "@tracecage/core";
import { createApp } from "./app.js";
import { EventHub } from "./event-hub.js";

export interface StartDashboardOptions {
  port?: number;
  host?: string;
  /** TraceCage home directory (defaults to $TRACECAGE_HOME or ~/.tracecage). */
  home?: string;
  staticDir?: string;
  /** Override the TraceStore (tests). */
  store?: ReturnType<typeof openTraceStore>;
}

export interface DashboardServer {
  url: string;
  port: number;
  hub: EventHub;
  stop(): void;
}

function resolveDefaultStaticDir(): string {
  const baseDir = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(baseDir, "dashboard"), join(baseDir, "../../dist")]) {
    if (existsSync(join(candidate, "index.html"))) return candidate;
  }
  return join(baseDir, "../../dist");
}

export function startDashboardServer(options: StartDashboardOptions = {}): DashboardServer {
  const port = options.port ?? 4319;
  const host = options.host ?? "127.0.0.1";
  const store = options.store ?? openTraceStore({ home: options.home });
  const hub = new EventHub(store);
  const app = createApp({
    store,
    hub,
    staticDir: options.staticDir ?? resolveDefaultStaticDir(),
  });

  const server = Bun.serve({
    port,
    hostname: host,
    fetch: app.fetch,
    // SSE connections are long-lived; never idle-timeout them.
    idleTimeout: 0,
  });

  return {
    url: `http://${host}:${server.port}`,
    port: server.port ?? port,
    hub,
    stop() {
      server.stop(true);
      hub.close();
      store.close();
    },
  };
}
