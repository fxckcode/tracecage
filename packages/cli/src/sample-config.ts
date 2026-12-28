export const SAMPLE_CONFIG = `# TraceCage scenario — see https://github.com/fxckcode/tracecage
version: 1
name: echo-smoke
agents: [claude, codex]
workspace: ./workspace
prompt: "Call the echo tool with 'hello'"
timeout_seconds: 300
mcp_servers:
  - name: echo
    transport: stdio
    # Runs inside the sandbox, so the path is relative to the workspace copy.
    command: node
    args: ["./echo-server.mjs"]
skills: []
plugins: []
`;

/** A dependency-free stdio MCP server with one tool, so the sample scenario runs as written. */
export const SAMPLE_SERVER = `import { createInterface } from "node:readline";

const echo = {
  name: "echo",
  description: "Echo the given text back",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
};
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const { id, method, params = {} } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    const serverInfo = { name: "echo", version: "1.0.0" };
    const { protocolVersion } = params;
    send({ id, result: { protocolVersion, serverInfo, capabilities: { tools: {} } } });
  } else if (method === "tools/list") {
    send({ id, result: { tools: [echo] } });
  } else if (method === "tools/call" && params.name === "echo") {
    const text = String(params.arguments?.text ?? "");
    send({ id, result: { content: [{ type: "text", text }] } });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
});
`;
