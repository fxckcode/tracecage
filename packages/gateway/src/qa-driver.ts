/**
 * Entry point run with Node inside a QA sandbox. It stages the snapshot it receives on stdin,
 * starts the one target and drives it with the MCP SDK for as long as stdin stays open.
 */
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { DriverMessage, DriverRequest, McpServerConfig } from "@tracecage/core";
import { bridge } from "./bridge.js";
import { type GatewayConfig, recorderFor, upstreamFor } from "./config.js";

const run = promisify(execFile);
const send = (message: DriverMessage) => process.stdout.write(`${JSON.stringify(message)}\n`);
const running = new Map<number, AbortController>();
const client = new Client({ name: "tracecage-qa", version: "1" });
let closing = false;

async function init(request: Extract<DriverRequest, { op: "init" }>): Promise<void> {
  for (const file of request.files) {
    const path = resolve(file.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(file.data, "base64"));
  }
  const [command, ...args] = request.prepare ?? [];
  if (command) {
    await run(command, args, { timeout: request.timeoutMs }).catch((error) => {
      throw new Error(`prepare step failed: ${error.message}`);
    });
  }
  const server: McpServerConfig = { name: "target", transport: "stdio", ...request.target };
  const config: GatewayConfig = {
    eventsPath: "",
    port: 0,
    servers: [server],
    redaction: request.redaction,
  };
  const [near, far] = InMemoryTransport.createLinkedPair();
  await bridge(
    far,
    upstreamFor(server),
    recorderFor(config, server, (event) => send({ event })),
  );
  client.onclose = () => {
    if (!closing) send({ closed: "the target closed the connection" });
  };
  await client.connect(near, { timeout: request.timeoutMs });
}

async function handle(request: DriverRequest): Promise<unknown> {
  if (request.op === "init") return init(request);
  if (request.op === "cancel") return running.get(request.target)?.abort();
  const abort = new AbortController();
  running.set(request.id, abort);
  const options = { timeout: request.timeoutMs, signal: abort.signal };
  try {
    if (request.op === "call") {
      const params = { name: request.name, arguments: request.args };
      return await client.callTool(params, undefined, options);
    }
    const tools = [];
    let cursor: string | undefined;
    // Bounded, so a target cannot page forever.
    for (let page = 0; page < 20; page++) {
      const result = await client.listTools(cursor ? { cursor } : {}, options);
      tools.push(...result.tools);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return tools;
  } finally {
    running.delete(request.id);
  }
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const request = JSON.parse(line) as DriverRequest;
  handle(request).then(
    (result) => send({ id: request.id, ok: true, result }),
    (error: Error) => send({ id: request.id, ok: false, error: error.message }),
  );
});
lines.on("close", () => {
  closing = true;
  // Closing the client closes the target's stdin, which the SDK escalates to a kill.
  void client.close().finally(() => process.exit(0));
});
