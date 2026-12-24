import { existsSync } from "node:fs";
import { join } from "node:path";
import type { StoredRunStatus, TraceStore } from "@tracecage/core";
import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { streamSSE } from "hono/streaming";
import type { EventHub } from "./event-hub.js";

const RUN_STATUSES = new Set<StoredRunStatus>(["running", "success", "error", "no_mcp_called"]);

const PLACEHOLDER_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>TraceCage</title></head>
<body><p>UI not built — run <code>bun run --filter @tracecage/dashboard build</code></p></body>
</html>`;

/** Reads a bounded integer query parameter; null means it was given and is not valid. */
function intParam(value: string | undefined, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  const n = Number(value);
  return value !== "" && Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/** Local midnight `days - 1` days ago, so the range covers whole calendar days. */
export function rangeStart(days: number, now = new Date()): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1)).getTime();
}

export interface CreateAppOptions {
  store: TraceStore;
  hub: EventHub;
  /** Directory with the built UI (must contain index.html); placeholder page otherwise. */
  staticDir?: string;
}

export function createApp({ store, hub, staticDir }: CreateAppOptions): Hono {
  const app = new Hono();

  app.onError((err, c) => c.json({ error: String(err.message ?? err) }, 500));

  const api = new Hono();

  api.get("/runs", (c) => {
    const q = c.req.query();
    const status = q.status;
    if (status !== undefined && !RUN_STATUSES.has(status as StoredRunStatus)) {
      return c.json({ error: `invalid status "${status}"` }, 400);
    }
    const limit = intParam(q.limit, 50, 1, 200);
    const offset = intParam(q.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    if (limit === null || offset === null) {
      return c.json({ error: "limit must be 1-200 and offset 0 or more" }, 400);
    }
    let before: { startedAt: number; id: string } | undefined;
    if (q.beforeStartedAt !== undefined || q.beforeId !== undefined) {
      const startedAt = intParam(q.beforeStartedAt, -1, 0, Number.MAX_SAFE_INTEGER);
      if (startedAt === null || startedAt < 0 || !q.beforeId) {
        return c.json(
          { error: "beforeStartedAt (integer >= 0) and beforeId must both be provided" },
          400,
        );
      }
      before = { startedAt, id: q.beforeId };
    }
    const { runs, total } = store.searchRuns({
      agent: q.agent,
      status: status as StoredRunStatus | undefined,
      scenario: q.scenario,
      batchId: q.batch,
      search: q.q,
      before,
      limit,
      offset,
    });
    const summaries = store.getRunSummaries(runs);
    return c.json({
      runs: runs.map((run) => ({
        run,
        summary: summaries.get(run.id) ?? store.getRunSummary(run.id),
      })),
      total,
    });
  });

  api.get("/overview", (c) => c.json(store.getOverview()));

  api.get("/runs/:id", (c) => {
    const run = store.getRun(c.req.param("id"));
    if (!run) return c.json({ error: "run not found" }, 404);
    return c.json({ run, summary: store.getRunSummary(run.id) });
  });

  api.get("/runs/:id/invocations", (c) => {
    const run = store.getRun(c.req.param("id"));
    if (!run) return c.json({ error: "run not found" }, 404);
    return c.json({ invocations: store.listInvocations(run.id) });
  });

  api.get("/runs/:id/events", (c) => {
    const run = store.getRun(c.req.param("id"));
    if (!run) return c.json({ error: "run not found" }, 404);
    const after = c.req.query("after");
    return c.json({
      events: store.listEvents(run.id, after === undefined ? {} : { afterId: Number(after) }),
    });
  });

  api.get("/invocations", (c) => {
    const q = c.req.query();
    if (q.status !== undefined && q.status !== "ok" && q.status !== "error") {
      return c.json({ error: `invalid status "${q.status}"` }, 400);
    }
    const limit = intParam(q.limit, 50, 1, 200);
    const offset = intParam(q.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    if (limit === null || offset === null) {
      return c.json({ error: "limit must be 1-200 and offset 0 or more" }, 400);
    }
    return c.json(
      store.searchInvocations({
        method: q.method,
        status: q.status,
        server: q.server,
        tool: q.tool,
        search: q.q,
        limit,
        offset,
      }),
    );
  });

  api.get("/stats", (c) => {
    const days = intParam(c.req.query("days"), 0, 1, 366);
    if (days === null) return c.json({ error: "days must be 1-366" }, 400);
    return c.json(store.getStats(days === 0 ? {} : { since: rangeStart(days) }));
  });

  api.get("/batches", (c) => {
    const limit = c.req.query("limit");
    return c.json({
      batches: store.listBatches(limit === undefined ? {} : { limit: Number(limit) }),
    });
  });

  api.get("/batches/:id", (c) => {
    const runs = store.getBatch(c.req.param("id"));
    if (!runs.length) return c.json({ error: "batch not found" }, 404);
    const summaries = store.getRunSummaries(runs);
    return c.json({
      batchId: c.req.param("id"),
      scenarioName: runs[0]?.scenarioName,
      entries: runs.map((run) => {
        const diff = store.getDiff(run.id);
        return {
          run,
          summary: summaries.get(run.id) ?? store.getRunSummary(run.id),
          diff: diff
            ? {
                filesAdded: diff.filesAdded,
                filesModified: diff.filesModified,
                filesDeleted: diff.filesDeleted,
              }
            : null,
        };
      }),
    });
  });

  api.get("/runs/:id/diff", (c) => {
    const run = store.getRun(c.req.param("id"));
    if (!run) return c.json({ error: "run not found" }, 404);
    return c.json({ diff: store.getDiff(run.id) });
  });

  api.get("/events", (c) => {
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({
        event: "ready",
        data: JSON.stringify({ cursor: hub.currentCursor() }),
        id: "0",
      });

      const unsubscribe = hub.subscribe((e) => {
        stream
          .writeSSE({ event: e.event, data: JSON.stringify(e.data), id: String(e.seq) })
          .catch(() => {});
      });
      const heartbeat = setInterval(() => {
        stream.writeSSE({ event: "ping", data: "{}" }).catch(() => {});
      }, 15000);
      heartbeat.unref?.();

      stream.onAbort(() => {
        clearInterval(heartbeat);
        unsubscribe();
      });
      await new Promise<void>((resolve) => stream.onAbort(resolve));
    });
  });

  api.all("*", (c) => c.json({ error: "not found" }, 404));
  app.route("/api", api);

  const uiDir =
    staticDir !== undefined && existsSync(join(staticDir, "index.html")) ? staticDir : undefined;
  if (uiDir !== undefined) {
    app.use("/*", serveStatic({ root: uiDir }));
    app.get("/*", async (c) => {
      if (c.req.path.startsWith("/api/")) return c.json({ error: "not found" }, 404);
      return c.html(await Bun.file(join(uiDir, "index.html")).text());
    });
  } else {
    app.get("/*", (c) => {
      if (c.req.path.startsWith("/api/")) return c.json({ error: "not found" }, 404);
      return c.html(PLACEHOLDER_HTML);
    });
  }

  return app;
}
