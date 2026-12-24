import { afterEach, describe, expect, test } from "bun:test";
import { type Run, type TraceStore, openTraceStore } from "@tracecage/core";
import { createApp } from "../src/server/app.js";
import { EventHub } from "../src/server/event-hub.js";
import { applyLiveRuns } from "../src/ui/lib/runs.js";

const stores: TraceStore[] = [];
const hubs: EventHub[] = [];

afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
  for (const store of stores.splice(0)) store.close();
});

const RUN = { agent: "claude", scenarioName: "echo-smoke", prompt: "p", workspaceSrc: "/w" };

/** One old agy run followed by 120 claude runs: more than any single page used to show. */
function history() {
  const store = openTraceStore({ dbPath: ":memory:" });
  stores.push(store);
  store.createRun({ ...RUN, id: "agy-oldest", agent: "agy", startedAt: 1 });
  for (let i = 0; i < 120; i++) store.createRun({ ...RUN, id: `c${i}`, startedAt: 100 + i });
  const hub = new EventHub(store, 10);
  hubs.push(hub);
  const app = createApp({ store, hub });
  const get = async (path: string) => (await app.request(path)).json();
  return { store, hub, app, get };
}

const ids = (body: { runs: { run: Run }[] }) => body.runs.map((r) => r.run.id);

describe("runs over a long history", () => {
  test("reaches and searches the oldest run, with the unpaginated total", async () => {
    const { get } = history();
    const last = await get("/api/runs?limit=50&offset=100");
    expect(last.total).toBe(121);
    expect(ids(last).at(-1)).toBe("agy-oldest");
    const found = await get("/api/runs?limit=50&q=OLDEST");
    expect(found.total).toBe(1);
    expect(ids(found)).toEqual(["agy-oldest"]);
  });

  test("until keeps later pages in place while new runs arrive", async () => {
    const { store, app, get } = history();
    const path = "/api/runs?limit=50&offset=50&until=219";
    const before = await get(path);
    store.createRun({ ...RUN, id: "fresh", startedAt: 1000 });
    const after = await get(path);
    expect(ids(after)).toEqual(ids(before));
    expect(after.total).toBe(before.total);
    expect((await app.request("/api/runs?until=soon")).status).toBe(400);
  });

  test("lists agents from the whole history", async () => {
    const { get } = history();
    const { agents } = await get("/api/agents");
    expect(agents.map((r: Run) => r.id)).toEqual(["agy-oldest", "c119"]);
  });

  test("serves sidebar totals", async () => {
    const { get } = history();
    expect(await get("/api/totals")).toEqual({ runs: 121, calls: 0, servers: [] });
  });
});

describe("EventHub over a long history", () => {
  test("does not replay stored rows to a new subscriber", async () => {
    const { store, hub } = history();
    for (let i = 0; i < 1100; i++) store.createRun({ ...RUN, id: `more${i}` });
    const seen: string[] = [];
    const unsubscribe = hub.subscribe((e) => seen.push((e.data as { run: Run }).run.id));
    await Bun.sleep(60);
    store.createRun({ ...RUN, id: "live" });
    await Bun.sleep(60);
    unsubscribe();
    expect(seen).toEqual(["live"]);
  });
});

describe("applyLiveRuns", () => {
  test("updates shown rows in place and never adds or reorders them", () => {
    const { store } = history();
    const rows = store
      .listRuns({ limit: 2, offset: 50 })
      .map((run) => ({ run, summary: store.getRunSummary(run.id) }));
    const [first, second] = rows as [(typeof rows)[0], (typeof rows)[0]];
    const summary = { ...second.summary, errorCount: 3 };
    const update = { ...second.run, status: "error" as const, updatedAt: second.run.updatedAt + 1 };
    const fresh = { ...first.run, id: "fresh", startedAt: 1000 };
    expect(applyLiveRuns(rows, [fresh, update], { [update.id]: summary })).toEqual([
      first,
      { run: update, summary },
    ]);
    const stale = { ...second.run, status: "error" as const, updatedAt: second.run.updatedAt - 1 };
    expect(applyLiveRuns(rows, [stale], {})).toEqual(rows);
  });
});
