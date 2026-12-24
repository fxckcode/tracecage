import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTraceStore } from "@tracecage/core";
import { createApp } from "../src/server/app.js";
import { EventHub } from "../src/server/event-hub.js";

// Time the dashboard API against a generated history. It never touches ~/.tracecage: the database
// goes to $TRACECAGE_HOME when set (and is reused if it already exists), else to a temporary
// directory that is removed afterwards.
// Usage: bun packages/dashboard/scripts/bench.ts [runs=5000] [invocations=100000]

const RUNS = Number(process.argv[2] ?? 5000);
const INVOCATIONS = Number(process.argv[3] ?? 100_000);
const REPEATS = 15;

const home = process.env.TRACECAGE_HOME ?? mkdtempSync(join(tmpdir(), "tracecage-bench-"));
const dbPath = join(home, "tracecage.db");

/** Deterministic, so two measurements run over the same history. */
function generate(): void {
  openTraceStore({ home }).close(); // schema and migrations
  const db = new Database(dbPath);
  const run = db.prepare(
    `INSERT INTO runs (id, batch_id, agent, scenario_name, prompt, status, started_at, finished_at,
       updated_at, exit_code, workspace_src) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '/bench')`,
  );
  const call = db.prepare(
    `INSERT INTO mcp_invocations (run_id, server_name, transport, method, tool_name, args_json,
       response_json, latency_ms, status, created_at) VALUES (?, ?, 'stdio', ?, ?, ?, ?, ?, ?, ?)`,
  );
  const agents = ["claude", "codex", "opencode"];
  const statuses = ["success", "success", "success", "error", "no_mcp_called"];
  const tools = ["echo", "read_file", "write_file", "search", "fetch", "query"];
  const filler = "lorem ipsum dolor sit amet ".repeat(30);
  const start = Date.now() - 90 * 86_400_000;
  const step = Math.floor((90 * 86_400_000) / RUNS);
  const perRun = Math.ceil(INVOCATIONS / RUNS);

  db.transaction(() => {
    let written = 0;
    for (let i = 0; i < RUNS; i++) {
      // One agent only ran long ago, so the newest runs never mention it.
      const agent = i < 20 ? "agy" : (agents[i % agents.length] as string);
      const id = `${agent}-${String(i).padStart(8, "0")}`;
      const at = start + i * step;
      run.run(
        id,
        i % 10 < 3 ? `batch-${Math.floor(i / 10)}` : null,
        agent,
        `scenario-${i % 40}`,
        "bench prompt",
        statuses[i % statuses.length] as string,
        at,
        at + 30_000,
        at + 30_000,
      );
      for (let j = 0; j < perRun && written < INVOCATIONS; j++, written++) {
        const tool = tools[(i + j) % tools.length] as string;
        call.run(
          id,
          `server-${j % 3}`,
          j === 0 ? "tools/list" : "tools/call",
          j === 0 ? null : tool,
          JSON.stringify({ path: `/w/file-${written}.txt`, note: filler.slice(0, 200) }),
          JSON.stringify({ content: [{ type: "text", text: filler }] }),
          (written * 7919) % 2000,
          written % 17 === 0 ? "error" : "ok",
          at + j,
        );
      }
    }
  })();
  run.finalize();
  call.finalize();
  db.close();
}

function median(samples: number[]): number {
  return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)] as number;
}

function removeDirWithRetry(dir: string): void {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 29) throw err;
      Bun.sleepSync(100);
    }
  }
}

if (!existsSync(dbPath)) generate();
// Opening applies pending migrations, so on an older database this times the upgrade.
const opened = performance.now();
const store = openTraceStore({ home });
const openMs = performance.now() - opened;
const hub = new EventHub(store, 20);
const app = createApp({ store, hub });

/** `needs` names a response field that only exists once the server supports the request. */
const requests: { name: string; path: string; needs?: string }[] = [
  { name: "runs, first page of 50", path: "/api/runs?limit=50" },
  { name: "runs, last page of 50", path: `/api/runs?limit=50&offset=${Math.max(0, RUNS - 50)}` },
  { name: "runs, default page (50)", path: "/api/runs" },
  { name: "runs, search by ID", path: "/api/runs?limit=50&q=00000007", needs: "total" },
  { name: "runs, search without matches", path: "/api/runs?limit=50&q=zzz", needs: "total" },
  { name: "overview (sidebar + agents)", path: "/api/overview", needs: "agents" },
  { name: "stats, all history", path: "/api/stats" },
  { name: "stats, 7 days", path: "/api/stats?days=7" },
  { name: "calls, first page", path: "/api/invocations?method=tools%2Fcall&limit=50" },
  { name: "calls, payload search", path: "/api/invocations?q=file-500.txt&limit=50" },
  { name: "comparisons list", path: "/api/batches" },
];

console.log(`${RUNS} runs, ${INVOCATIONS} invocations, median of ${REPEATS}`);
console.log(
  `database: ${(statSync(dbPath).size / 1e6).toFixed(0)} MB, opened in ${openMs.toFixed(0)} ms`,
);
console.log("| Request | ms | KB |\n| --- | ---: | ---: |");
for (const { name, path, needs } of requests) {
  const samples: number[] = [];
  let body = "";
  let status = 200;
  for (let i = 0; i < REPEATS; i++) {
    const from = performance.now();
    const res = await app.request(path);
    body = await res.text();
    samples.push(performance.now() - from);
    status = res.status;
  }
  const supported = status === 200 && (!needs || needs in JSON.parse(body));
  console.log(
    supported
      ? `| ${name} | ${median(samples).toFixed(1)} | ${(body.length / 1024).toFixed(0)} |`
      : `| ${name} | n/a | n/a |`,
  );
}

// What a browser receives right after connecting, with nothing new in the database.
let replayed = 0;
const from = performance.now();
const unsubscribe = hub.subscribe(() => replayed++);
const seed = performance.now() - from;
await Bun.sleep(1000);
unsubscribe();
console.log(`| live updates, connect | ${seed.toFixed(1)} | ${replayed} stale events in 1 s |`);

hub.close();
store.close();
if (!process.env.TRACECAGE_HOME) removeDirWithRetry(home);
