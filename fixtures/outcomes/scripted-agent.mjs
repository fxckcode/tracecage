// Deterministic, credential-free agent used only by the outcome integration tests.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const outcome = process.argv[2];
if (!["called", "tool-error", "no-call"].includes(outcome)) throw new Error("Unknown outcome");
const gateway = spawn(
  "node",
  ["/tracecage/bin/gateway.mjs", "stdio", "/tracecage/gateway.json", "ref-stdio"],
  { stdio: ["pipe", "pipe", "inherit"] },
);
const lines = createInterface({ input: gateway.stdout });
const pending = new Map();
lines.on("line", (line) => {
  const message = JSON.parse(line);
  const reply = pending.get(message.id);
  if (reply) {
    pending.delete(message.id);
    reply(message);
  }
});
let id = 0;
function send(method, params) {
  const requestId = ++id;
  gateway.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
  return new Promise((resolve, reject) => {
    pending.set(requestId, (response) =>
      response.error ? reject(new Error(response.error.message)) : resolve(response.result),
    );
  });
}
await send("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "scripted-agent", version: "1" },
});
gateway.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
await send("tools/list", {});
if (outcome === "called") {
  await send("tools/call", { name: "echo", arguments: { text: "hello from tracecage" } });
  appendFileSync("/workspace/src/hello.txt", "\nfixture change\n");
} else if (outcome === "tool-error") {
  const result = await send("tools/call", {
    name: "fail_tool",
    arguments: { reason: "fixture failure" },
  });
  if (!result.isError) throw new Error("Expected tool error");
}
gateway.stdin.end();
await new Promise((resolve, reject) =>
  gateway.on("exit", (code) =>
    code === 0 ? resolve() : reject(new Error(`Gateway exited ${code}`)),
  ),
);
