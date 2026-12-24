import { join } from "node:path";
import { openTraceStore, resolveTraceCageHome } from "@tracecage/core";

// Seed a few realistic demo runs into $TRACECAGE_HOME (or ~/.tracecage) for UI work.
// Usage: bun scripts/seed.ts [--live]
const store = openTraceStore({ home: resolveTraceCageHome() });

const success = store.createRun({
  agent: "claude",
  agentVersion: "2.0.31",
  scenarioName: "echo-smoke",
  prompt: "Call the echo tool with 'hello'",
  workspaceSrc: join(process.cwd(), "workspace"),
});
store.addEvent({ runId: success.id, type: "container_start", message: "tracecage/claude:local" });
store.recordInvocation({
  runId: success.id,
  serverName: "ref-stdio",
  transport: "stdio",
  method: "tools/list",
  latencyMs: 4.2,
  status: "ok",
});
store.recordInvocation({
  runId: success.id,
  serverName: "ref-stdio",
  transport: "stdio",
  method: "tools/call",
  toolName: "echo",
  args: { text: "hello" },
  response: { content: [{ type: "text", text: "hello" }] },
  latencyMs: 7.8,
  status: "ok",
});
store.addEvent({ runId: success.id, type: "stdout", message: "echo(hello) -> hello" });
store.addEvent({ runId: success.id, type: "container_stop" });
store.finishRun(success.id, { status: "success", exitCode: 0 });
store.saveDiff(success.id, {
  files: [
    { path: "out.txt", status: "added" },
    { path: "README.md", status: "modified" },
  ],
  patch: "diff --git a/out.txt b/out.txt\nnew file\n+hello\n",
});

for (const errorClass of ["transport", "json_rpc", "tool", "container"] as const) {
  const run = store.createRun({
    agent: "codex",
    scenarioName: "echo-smoke",
    prompt: "Call the echo tool with 'hello'",
    workspaceSrc: join(process.cwd(), "workspace"),
  });
  store.addEvent({ runId: run.id, type: "container_start" });
  if (errorClass !== "container") {
    store.recordInvocation({
      runId: run.id,
      serverName: "ref-stdio",
      transport: "stdio",
      method: "tools/call",
      toolName: "echo",
      args: { text: "hello" },
      latencyMs: 1200,
      status: "error",
      errorClass,
      errorMessage: `demo ${errorClass} failure`,
    });
  }
  store.addEvent({ runId: run.id, type: "stderr", message: `fatal: ${errorClass}` });
  store.finishRun(run.id, {
    status: "error",
    exitCode: 1,
    errorClass,
    errorMessage: `demo ${errorClass} failure`,
  });
}

const idle = store.createRun({
  agent: "opencode",
  scenarioName: "echo-smoke",
  prompt: "List files only",
  workspaceSrc: join(process.cwd(), "workspace"),
});
store.addEvent({ runId: idle.id, type: "stdout", message: "no tool use detected" });
store.finishRun(idle.id, { status: "no_mcp_called", exitCode: 0 });

console.log(`Seeded ${store.listRuns().length} runs into ${resolveTraceCageHome()}`);

if (process.argv.includes("--live")) {
  console.log("Live mode: appending one invocation per second (Ctrl+C to stop)");
  setInterval(() => {
    store.recordInvocation({
      runId: success.id,
      serverName: "ref-stdio",
      transport: "stdio",
      method: "tools/call",
      toolName: "echo",
      args: { text: `tick ${Date.now()}` },
      response: { content: [{ type: "text", text: "ok" }] },
      latencyMs: Math.random() * 50,
      status: "ok",
    });
  }, 1000);
} else {
  store.close();
}
