/**
 * Dependency-free stdio MCP server for direct QA sessions: it keeps disposable state on
 * disk and can probe, hang or crash on request, so isolation can be observed from outside.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const TOOLS = Object.entries({
  set: { value: { type: "string" } },
  get: {},
  version: {},
  probe: { port: { type: "number" } },
  sleep: { ms: { type: "number" } },
  crash: {},
}).map(([name, properties]) => ({
  name,
  inputSchema: { type: "object", properties, required: Object.keys(properties) },
}));

const read = (path) => (existsSync(path) ? readFileSync(path, "utf8").trim() : "(unset)");

async function reachable(url) {
  return fetch(url, { signal: AbortSignal.timeout(2000) }).then(
    () => true,
    () => false,
  );
}

async function call(name, args) {
  if (name === "set") {
    if (typeof args.value !== "string") return { text: "value must be a string", isError: true };
    writeFileSync("state.txt", args.value);
    return { text: "ok" };
  }
  if (name === "get") return { text: read("state.txt") };
  if (name === "version") return { text: read("version.txt") };
  if (name === "probe") {
    const paths = ["/var/run/docker.sock", "/home/node/.claude", "/home/node/.codex", ".env"];
    return {
      text: JSON.stringify({
        env: Object.keys(process.env),
        container: existsSync("/.dockerenv"),
        present: paths.filter(existsSync),
        network: await reachable("http://1.1.1.1/"),
        host: await reachable(`http://host.docker.internal:${args.port}/`),
      }),
    };
  }
  if (name === "sleep") {
    await new Promise((resolve) => setTimeout(resolve, args.ms));
    return { text: "slept" };
  }
  if (name === "crash") process.exit(3);
  throw new Error(`unknown tool: ${name}`);
}

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    const serverInfo = { name: "tracecage-qa-fixture", version: "1.0.0" };
    const { protocolVersion } = params;
    return send({ id, result: { protocolVersion, serverInfo, capabilities: { tools: {} } } });
  }
  if (method === "tools/list") return send({ id, result: { tools: TOOLS } });
  if (method !== "tools/call") {
    return send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
  try {
    const { text, isError } = await call(params.name, params.arguments ?? {});
    send({ id, result: { content: [{ type: "text", text }], isError } });
  } catch (error) {
    send({ id, error: { code: -32603, message: error.message } });
  }
});
