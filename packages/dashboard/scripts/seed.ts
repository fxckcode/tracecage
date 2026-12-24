import { join } from "node:path";
import { openTraceStore, resolveTraceCageHome } from "@tracecage/core";

// Seed a few realistic demo runs into $TRACECAGE_HOME (or ~/.tracecage) for UI work.
// Usage: bun scripts/seed.ts [--live]
const store = openTraceStore({ home: resolveTraceCageHome() });

const recordDiscovery = (
  runId: string,
  serverName: string,
  transport: "stdio" | "streamable_http" | "sse",
) => {
  store.recordInvocation({
    runId,
    serverName,
    transport,
    method: "initialize",
    latencyMs: 2.5,
    status: "ok",
  });
  store.recordInvocation({
    runId,
    serverName,
    transport,
    method: "tools/list",
    latencyMs: 3.5,
    status: "ok",
  });
};

const success = store.createRun({
  agent: "claude",
  agentVersion: "2.0.31",
  scenarioName: "echo-smoke",
  prompt: "Call the echo tool with 'hello'",
  workspaceSrc: join(process.cwd(), "workspace"),
});
store.addEvent({ runId: success.id, type: "container_start", message: "tracecage/claude:local" });
recordDiscovery(success.id, "ref-stdio", "stdio");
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

// A 3-agent batch for the Comparisons view (#12):
// claude success, codex error·tool, opencode no_mcp_called.
const batchId = crypto.randomUUID();
const batchScenario = "compare-smoke";
const batchPrompt = "Call echo on ref-stdio and ref-http with 'compare'";

const batchClaude = store.createRun({
  batchId,
  agent: "claude",
  agentVersion: "2.0.31",
  scenarioName: batchScenario,
  prompt: batchPrompt,
  workspaceSrc: join(process.cwd(), "workspace"),
});
store.addEvent({ runId: batchClaude.id, type: "stdout", message: "claude: calling both echoes" });
for (const [i, server] of ["ref-stdio", "ref-http"].entries()) {
  recordDiscovery(batchClaude.id, server, i === 0 ? "stdio" : "streamable_http");
  store.recordInvocation({
    runId: batchClaude.id,
    serverName: server,
    transport: i === 0 ? "stdio" : "streamable_http",
    method: "tools/call",
    toolName: "echo",
    args: { text: "compare" },
    response: { content: [{ type: "text", text: "compare" }] },
    latencyMs: i === 0 ? 42 : 130,
    status: "ok",
  });
}
store.finishRun(batchClaude.id, { status: "success", exitCode: 0 });
store.saveDiff(batchClaude.id, {
  files: [{ path: "result.txt", status: "added" }],
  patch:
    "diff --git a/result.txt b/result.txt\nnew file mode 100644\n--- /dev/null\n+++ b/result.txt\n@@ -0,0 +1 @@\n+compare\n",
});

const batchCodex = store.createRun({
  batchId,
  agent: "codex",
  agentVersion: "0.180.0",
  scenarioName: batchScenario,
  prompt: batchPrompt,
  workspaceSrc: join(process.cwd(), "workspace"),
});
recordDiscovery(batchCodex.id, "ref-stdio", "stdio");
recordDiscovery(batchCodex.id, "ref-http", "streamable_http");
store.recordInvocation({
  runId: batchCodex.id,
  serverName: "ref-stdio",
  transport: "stdio",
  method: "tools/call",
  toolName: "echo",
  args: { text: "compare" },
  response: { content: [{ type: "text", text: "compare" }] },
  latencyMs: 61,
  status: "ok",
});
store.recordInvocation({
  runId: batchCodex.id,
  serverName: "ref-http",
  transport: "streamable_http",
  method: "tools/call",
  toolName: "fail_tool",
  args: { reason: "demo" },
  response: { content: [{ type: "text", text: "fail_tool: demo" }], isError: true },
  latencyMs: 88,
  status: "error",
  errorClass: "tool",
  errorMessage: "fail_tool: demo",
});
store.addEvent({ runId: batchCodex.id, type: "stderr", message: "codex: tool call failed" });
store.finishRun(batchCodex.id, {
  status: "error",
  exitCode: 1,
  errorClass: "tool",
  errorMessage: "fail_tool: demo",
});
store.saveDiff(batchCodex.id, {
  files: [
    { path: "src/notes.txt", status: "modified" },
    { path: "tmp.log", status: "deleted" },
  ],
  patch:
    "diff --git a/src/notes.txt b/src/notes.txt\n--- a/src/notes.txt\n+++ b/src/notes.txt\n@@ -1 +1 @@\n-line one\n+line one (edited)\n",
});

const batchOpencode = store.createRun({
  batchId,
  agent: "opencode",
  scenarioName: batchScenario,
  prompt: batchPrompt,
  workspaceSrc: join(process.cwd(), "workspace"),
});
recordDiscovery(batchOpencode.id, "ref-stdio", "stdio");
store.addEvent({ runId: batchOpencode.id, type: "stdout", message: "opencode: no tool use" });
store.finishRun(batchOpencode.id, { status: "no_mcp_called", exitCode: 0 });

console.log(`Seeded ${store.listRuns().length} runs into ${resolveTraceCageHome()}`);
console.log(`Batch ${batchId}: claude=success codex=error(tool) opencode=no_mcp_called`);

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
