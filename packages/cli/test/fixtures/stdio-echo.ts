/** Dependency-free MCP stdio server, written into the test workspace. */
export const STDIO_ECHO = `
import { createInterface } from "node:readline";
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") send(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1" } });
  else if (m.method === "tools/list") send(m.id, { tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] });
  else if (m.method === "tools/call") send(m.id, { content: [{ type: "text", text: m.params.arguments?.text ?? "" }] });
  else send(m.id, {});
});
`;
