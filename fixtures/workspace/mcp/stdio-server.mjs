/**
 * The `ref-stdio` reference server as the agent sandbox runs it. The sandbox only holds the
 * workspace, without node_modules, so this speaks JSON-RPC directly with no dependencies.
 * It mirrors ../../mcp/tools.ts; packages/cli/test/sample-scenario.test.ts checks they match.
 */
import { createInterface } from "node:readline";

const object = (properties, required) => ({
  type: "object",
  properties,
  ...(required ? { required } : {}),
  additionalProperties: false,
});

const TOOLS = [
  {
    name: "echo",
    description: "Echo the given text back verbatim",
    inputSchema: object({ text: { type: "string" } }, ["text"]),
  },
  {
    name: "fail_tool",
    description: "Always returns a tool-level error (isError: true)",
    inputSchema: object({ reason: { type: "string" } }),
  },
  {
    name: "slow_tool",
    description: "Sleeps for `ms` milliseconds (default 250) then responds",
    inputSchema: object({ ms: { type: "number" } }),
  },
];

const text = (value) => ({ content: [{ type: "text", text: value }] });

async function call(name, args = {}) {
  if (name === "echo") return text(String(args.text ?? ""));
  if (name === "fail_tool") {
    return { ...text(`fail_tool: ${String(args.reason ?? "no reason given")}`), isError: true };
  }
  if (name === "slow_tool") {
    const ms = typeof args.ms === "number" && args.ms >= 0 ? args.ms : 250;
    await new Promise((resolve) => setTimeout(resolve, ms));
    return text(`slept ${ms}ms`);
  }
  throw new Error(`unknown tool: ${name}`);
}

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

async function handle({ id, method, params = {} }) {
  if (id === undefined) return; // notifications need no answer
  try {
    if (method === "initialize") {
      send({
        id,
        result: {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "tracecage-ref-stdio", version: "1.0.0" },
        },
      });
    } else if (method === "tools/list") send({ id, result: { tools: TOOLS } });
    else if (method === "tools/call") {
      send({ id, result: await call(params.name, params.arguments) });
    } else if (method === "ping") send({ id, result: {} });
    else send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (error) {
    send({ id, error: { code: -32603, message: error.message } });
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim()) handle(JSON.parse(line));
});
