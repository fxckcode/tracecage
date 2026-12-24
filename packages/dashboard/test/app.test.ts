import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TraceStore, openTraceStore } from "@tracecage/core";
import { createApp, rangeStart } from "../src/server/app.js";
import { EventHub } from "../src/server/event-hub.js";
import { startDashboardServer } from "../src/server/index.js";

const dirs: string[] = [];
const stores: TraceStore[] = [];
const hubs: EventHub[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tracecage-api-"));
  dirs.push(dir);
  return dir;
}

function makeStore(): TraceStore {
  const s = openTraceStore({ dbPath: join(tempDir(), "t.db") });
  stores.push(s);
  return s;
}

function makeApp(store: TraceStore, staticDir?: string) {
  const hub = new EventHub(store, 50);
  hubs.push(hub);
  return createApp({ store, hub, staticDir });
}

afterEach(() => {
  for (const h of hubs.splice(0)) h.close();
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) {
    for (let i = 0; i < 30; i++) {
      try {
        rmSync(d, { recursive: true, force: true });
        break;
      } catch (e) {
        if (i === 29) throw e;
        Bun.sleepSync(100);
      }
    }
  }
});

const RUN = { agent: "claude", scenarioName: "echo-smoke", prompt: "p", workspaceSrc: "/w" };

function seeded(store: TraceStore) {
  const run = store.createRun(RUN);
  store.recordInvocation({
    runId: run.id,
    serverName: "ref",
    transport: "stdio",
    method: "tools/call",
    toolName: "echo",
    latencyMs: 5,
    status: "ok",
  });
  store.addEvent({ runId: run.id, type: "stdout", message: "hello" });
  store.saveDiff(run.id, { files: [{ path: "a.txt", status: "added" }], patch: "p" });
  store.finishRun(run.id, { status: "success", exitCode: 0 });
  store.createRun({ ...RUN, agent: "codex", scenarioName: "other" });
  return run;
}

describe("REST API", () => {
  test("GET /api/runs returns runs with summaries and filters", async () => {
    const store = makeStore();
    const run = seeded(store);
    const app = makeApp(store);

    const all = await (await app.request("/api/runs")).json();
    expect(all.runs).toHaveLength(2);
    expect(all.total).toBe(2);
    const entry = all.runs.find((r: { run: { id: string } }) => r.run.id === run.id);
    expect(entry.summary.invocationCount).toBe(1);
    expect(entry.summary.durationMs).toBeGreaterThanOrEqual(0);

    const byAgent = await (await app.request("/api/runs?agent=codex")).json();
    expect(byAgent.runs).toHaveLength(1);
    expect(byAgent.total).toBe(1);
    const byScenario = await (await app.request("/api/runs?scenario=other")).json();
    expect(byScenario.runs).toHaveLength(1);
    const byStatus = await (await app.request("/api/runs?status=running")).json();
    expect(byStatus.runs).toHaveLength(1);

    const bad = await app.request("/api/runs?status=bogus");
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain("invalid status");
  });

  test("GET /api/runs paginates, searches server-side, anchors pages, and validates params", async () => {
    const store = makeStore();
    const r1 = store.createRun({
      ...RUN,
      id: "legacy-01",
      agent: "legacy",
      scenarioName: "needle-old",
      startedAt: 1000,
    });
    const r2 = store.createRun({ ...RUN, id: "claude-02", scenarioName: "mid", startedAt: 2000 });
    const r3 = store.createRun({ ...RUN, id: "codex-03", scenarioName: "new", startedAt: 3000 });
    const app = makeApp(store);

    const p1 = await (await app.request("/api/runs?limit=2&offset=0")).json();
    expect(p1.total).toBe(3);
    expect(p1.runs.map((x: { run: { id: string } }) => x.run.id)).toEqual([r3.id, r2.id]);

    // A new run arrives while the user is browsing; anchored page 2 must not shift.
    store.createRun({ ...RUN, id: "claude-04", scenarioName: "live-new", startedAt: 4000 });
    const p2 = await (
      await app.request(
        `/api/runs?limit=2&offset=2&beforeStartedAt=${r3.startedAt}&beforeId=${encodeURIComponent(r3.id)}`,
      )
    ).json();
    expect(p2.total).toBe(3);
    expect(p2.runs.map((x: { run: { id: string } }) => x.run.id)).toEqual([r1.id]);

    const found = await (await app.request("/api/runs?q=NEEDLE-OLD")).json();
    expect(found.total).toBe(1);
    expect(found.runs[0].run.id).toBe(r1.id);

    const unicode = store.createRun({
      ...RUN,
      id: "unicode-05",
      scenarioName: "Ándice-review",
      startedAt: 5000,
    });
    const foundUnicode = await (
      await app.request(`/api/runs?q=${encodeURIComponent("ándice")}`)
    ).json();
    expect(foundUnicode.total).toBe(1);
    expect(foundUnicode.runs[0].run.id).toBe(unicode.id);

    for (const query of [
      "runs?limit=0",
      "runs?limit=201",
      "runs?limit=",
      "runs?offset=-1",
      "runs?beforeStartedAt=1000",
      "runs?beforeId=abc",
      "runs?beforeStartedAt=nope&beforeId=abc",
    ]) {
      expect((await app.request(`/api/${query}`)).status).toBe(400);
    }
  });

  test("GET /api/overview derives agents from the entire history beyond 100 runs", async () => {
    const store = makeStore();
    const oldest = store.createRun({
      ...RUN,
      id: "ancient-1",
      agent: "ancient-agent",
      scenarioName: "first",
      startedAt: 100,
    });
    store.finishRun(oldest.id, { status: "success" });
    for (let i = 1; i <= 105; i++) {
      store.createRun({ ...RUN, id: `claude-${i}`, agent: "claude", startedAt: 100 + i });
    }
    const app = makeApp(store);
    const res = await app.request("/api/overview");
    expect(res.status).toBe(200);
    const overview = await res.json();
    expect(overview.runCount).toBe(106);
    expect(overview.agents.map((a: { agent: string }) => a.agent)).toEqual([
      "ancient-agent",
      "claude",
    ]);
  });

  test("GET /api/runs/:id returns detail or 404", async () => {
    const store = makeStore();
    const run = seeded(store);
    const app = makeApp(store);

    const res = await app.request(`/api/runs/${run.id}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.run.id).toBe(run.id);
    expect(body.summary.invocationCount).toBe(1);

    const missing = await app.request("/api/runs/nope");
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toBe("run not found");
  });

  test("GET invocations, events (with ?after), and diff", async () => {
    const store = makeStore();
    const run = seeded(store);
    const app = makeApp(store);

    const inv = await (await app.request(`/api/runs/${run.id}/invocations`)).json();
    expect(inv.invocations).toHaveLength(1);
    expect(inv.invocations[0].toolName).toBe("echo");

    const evts = await (await app.request(`/api/runs/${run.id}/events`)).json();
    expect(evts.events).toHaveLength(1);
    const after = await (
      await app.request(`/api/runs/${run.id}/events?after=${evts.events[0].id}`)
    ).json();
    expect(after.events).toHaveLength(0);

    const diff = await (await app.request(`/api/runs/${run.id}/diff`)).json();
    expect(diff.diff.filesAdded).toBe(1);
    expect(diff.diff.patch).toBe("p");

    const noDiff = store.createRun(RUN);
    const d2 = await (await app.request(`/api/runs/${noDiff.id}/diff`)).json();
    expect(d2.diff).toBeNull();

    expect((await app.request("/api/runs/nope/diff")).status).toBe(404);
    expect((await app.request("/api/nope")).status).toBe(404);
  });

  test("static SPA fallback and placeholder", async () => {
    const store = makeStore();
    const dir = tempDir();
    writeFileSync(join(dir, "index.html"), "<html><body>UI</body></html>");
    writeFileSync(join(dir, "app.js"), "console.log(1)");

    const app = makeApp(store, dir);
    expect((await app.request("/")).status).toBe(200);
    expect(await (await app.request("/app.js")).text()).toContain("console.log");
    const spa = await app.request("/runs/some-id");
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("UI");

    const bare = makeApp(store, join(dir, "missing"));
    expect(await (await bare.request("/")).text()).toContain("UI not built");
  });
});

describe("SSE /api/events", () => {
  test("streams ready then live changes, and cleans up on abort", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "t.db");
    const storeA = openTraceStore({ dbPath });
    stores.push(storeA);

    const server = startDashboardServer({ port: 0, host: "127.0.0.1", store: storeA });

    const controller = new AbortController();
    const res = await fetch(`${server.url}/api/events`, { signal: controller.signal });
    expect(res.status).toBe(200);

    if (!res.body) throw new Error("no response body");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const events: { event: string; data: string }[] = [];
    const collect = (value: Uint8Array) => {
      buffer += decoder.decode(value, { stream: true });
      for (const m of buffer.matchAll(/event: ([\w.]+)\ndata: (.*)/g)) {
        events.push({ event: m[1] ?? "", data: m[2] ?? "" });
      }
    };
    const readUntil = async (want: string, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (buffer.includes(`event: ${want}`)) return;
        const { done, value } = await reader.read();
        if (done) break;
        if (value) collect(value);
      }
      if (!buffer.includes(`event: ${want}`)) {
        throw new Error(`timed out waiting for "${want}". Got: ${buffer}`);
      }
    };

    await readUntil("ready");
    expect(events[0]?.event).toBe("ready");

    // A second process-style writer on the same file.
    const storeB = openTraceStore({ dbPath });
    stores.push(storeB);
    const run = storeB.createRun(RUN);
    storeB.recordInvocation({
      runId: run.id,
      serverName: "ref",
      transport: "stdio",
      method: "tools/call",
      toolName: "echo",
      latencyMs: 1,
      status: "ok",
    });

    await readUntil("invocation.created");
    expect(events.some((e) => e.event === "run.updated")).toBe(true);
    const inv = events.find((e) => e.event === "invocation.created");
    expect(JSON.parse(inv?.data ?? "{}").toolName).toBe("echo");

    controller.abort();
    // give the hub a tick to unsubscribe
    await Bun.sleep(200);
    expect(server.hub.subscriberCount).toBe(0);
    server.stop();
  }, 15000);

  test("EventHub.currentCursor initializes to latest id even beyond 1000 rows", () => {
    const store = openTraceStore({ dbPath: ":memory:" });
    stores.push(store);
    const run = store.createRun(RUN);
    for (let i = 0; i < 1050; i++) {
      store.recordInvocation({
        runId: run.id,
        serverName: "ref",
        transport: "stdio",
        method: "tools/call",
        toolName: "echo",
        latencyMs: 1,
        status: "ok",
      });
    }
    const hub = new EventHub(store);
    hubs.push(hub);
    expect(hub.currentCursor().invocationId).toBe(1050);
  });
});

describe("batches API", () => {
  test("GET /api/batches and /api/batches/:id return grouped runs with summaries", async () => {
    const store = makeStore();
    const a = store.createRun({ ...RUN, batchId: "b-1", agent: "claude" });
    const b = store.createRun({ ...RUN, batchId: "b-1", agent: "codex" });
    store.finishRun(a.id, { status: "success", exitCode: 0 });
    store.finishRun(b.id, { status: "error", exitCode: 1, errorClass: "container" });
    store.saveDiff(a.id, { files: [{ path: "x", status: "added" }], patch: "p" });
    seeded(store); // unbatched run must not appear
    const app = makeApp(store);

    const list = await (await app.request("/api/batches")).json();
    expect(list.batches).toHaveLength(1);
    expect(list.batches[0].agents.sort()).toEqual(["claude", "codex"]);
    expect(list.batches[0].statusCounts.error).toBe(1);

    const detail = await (await app.request("/api/batches/b-1")).json();
    expect(detail.scenarioName).toBe("echo-smoke");
    expect(detail.entries).toHaveLength(2);
    const claude = detail.entries.find((e: { run: { agent: string } }) => e.run.agent === "claude");
    expect(claude.diff.filesAdded).toBe(1);
    const codex = detail.entries.find((e: { run: { agent: string } }) => e.run.agent === "codex");
    expect(codex.diff).toBeNull();

    const missing = await app.request("/api/batches/nope");
    expect(missing.status).toBe(404);
  });
});

describe("calls and stats", () => {
  function withTwoRuns() {
    const store = makeStore();
    const old = store.createRun({ ...RUN, startedAt: rangeStart(7) - 1 });
    const recent = store.createRun({ ...RUN, agent: "codex", startedAt: rangeStart(7) });
    const call = { transport: "stdio", method: "tools/call", latencyMs: 5, status: "ok" } as const;
    store.recordInvocation({ ...call, runId: old.id, serverName: "a", toolName: "echo" });
    store.recordInvocation({
      ...call,
      runId: recent.id,
      serverName: "b",
      toolName: "fail_tool",
      status: "error",
      errorClass: "tool",
      errorMessage: "boom",
    });
    return makeApp(store);
  }

  test("GET /api/invocations filters across runs and reports the total", async () => {
    const app = withTwoRuns();
    const all = await (await app.request("/api/invocations?limit=1")).json();
    expect(all.total).toBe(2);
    expect(all.invocations).toHaveLength(1);
    const failed = await (await app.request("/api/invocations?status=error&q=BOOM")).json();
    expect(failed.total).toBe(1);
    expect(failed.invocations[0]).toMatchObject({ agent: "codex", toolName: "fail_tool" });
  });

  test("rejects invalid parameters", async () => {
    const app = withTwoRuns();
    for (const query of [
      "invocations?status=nope",
      "invocations?limit=0",
      "invocations?limit=201",
      "invocations?limit=",
      "invocations?offset=-1",
      "stats?days=0",
      "stats?days=1.5",
    ]) {
      expect((await app.request(`/api/${query}`)).status).toBe(400);
    }
  });

  test("GET /api/stats covers whole calendar days", async () => {
    const app = withTwoRuns();
    expect((await (await app.request("/api/stats")).json()).calls.calls).toBe(2);
    const week = await (await app.request("/api/stats?days=7")).json();
    expect(week.calls).toMatchObject({ calls: 1, errors: 1 });
    expect(week.servers).toEqual([{ server: "b", calls: 1, errors: 1 }]);
  });
});
