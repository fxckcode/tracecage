import { execFile } from "node:child_process";
/**
 * Entry point run with Node inside a QA sandbox. It stages the snapshot it receives on stdin,
 * starts the one target and drives it with the MCP SDK for as long as stdin stays open.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import type { DriverMessage, DriverRequest, McpServerConfig } from "@tracecage/core";
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { bridge } from "./bridge.js";
import { type GatewayConfig, recorderFor, upstreamFor } from "./config.js";
import { subjectTransport } from "./subject.js";

const run = promisify(execFile);
const send = (message: DriverMessage) => process.stdout.write(`${JSON.stringify(message)}\n`);
const running = new Map<number, AbortController>();
/** Marks an error object the target itself sent, which nothing it sends can imitate. */
const fromServer = {};
const client = new Client({ name: "tracecage-qa", version: "1" });
let closing = false;
const schemas = new Map<string, object>();
let baseline: Map<string, string> | undefined;

// Only path changes cross the sandbox boundary, never file contents.
function inventory() {
  const files = new Map<string, string>();
  function visit(dir: string) {
    for (const name of readdirSync(dir)) {
      const path = dir !== "." ? `${dir}/${name}` : name;
      const stat = lstatSync(path);
      if (stat.isDirectory()) visit(path);
      else {
        if (!stat.isFile() || files.size >= 10000) throw new Error("unsupported workspace");
        files.set(
          path,
          `${stat.mode}:${createHash("sha256").update(readFileSync(path)).digest("hex")}`,
        );
      }
    }
  }
  visit(".");
  return files;
}

function changes() {
  if (!baseline) throw new Error("workspace evidence unavailable");
  const before = baseline;
  const after = inventory();
  return {
    added: [...after.keys()].filter((path) => !before.has(path)),
    deleted: [...before.keys()].filter((path) => !after.has(path)),
    modified: [...before.keys()].filter(
      (path) => after.has(path) && after.get(path) !== before.get(path),
    ),
  };
}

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
  try {
    baseline = inventory();
  } catch {
    baseline = undefined;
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
    request.subject ? await subjectTransport(request.subject) : upstreamFor(server),
    recorderFor(config, server, (event) => send({ event })),
  );
  client.onclose = () => {
    if (!closing) send({ closed: "the target closed the connection" });
  };
  await client.connect(near, { timeout: request.timeoutMs });
  // The SDK client raises invalid params too, e.g. for a result that breaks its output schema.
  const receive = near.onmessage;
  near.onmessage = (message, extra) => {
    if ("error" in message && message.error.code === -32602) message.error.data = fromServer;
    receive?.(message, extra);
  };
}

async function handle(request: DriverRequest): Promise<unknown> {
  if (request.op === "init") return init(request);
  if (request.op === "cancel") return running.get(request.target)?.abort();
  if (request.op === "workspace") return changes();
  const abort = new AbortController();
  running.set(request.id, abort);
  const options = { timeout: request.timeoutMs, signal: abort.signal };
  try {
    if (request.op === "call") {
      if (request.validate) {
        // Compile untrusted schemas only in the isolated process.
        const schema = schemas.get(request.name);
        const Validator =
          schema &&
          "$schema" in schema &&
          schema.$schema === "https://json-schema.org/draft/2020-12/schema"
            ? Ajv2020
            : Ajv;
        if (
          !schema ||
          !new Validator({ strict: false, ownProperties: true }).validate(schema, request.args)
        ) {
          throw Object.assign(new Error("invalid tool arguments"), { kind: "invalid_args" });
        }
      }
      const params = { name: request.name, arguments: request.args };
      return await client.callTool(params, undefined, options);
    }
    const tools = [];
    let cursor: string | undefined;
    // Bounded, so a target cannot page forever.
    for (let page = 0; page < 20; page++) {
      const result = await client.listTools(cursor ? { cursor } : {}, options);
      for (const tool of result.tools) schemas.set(tool.name, tool.inputSchema);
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
    (error: Error & { kind?: "invalid_args" }) =>
      send({
        id: request.id,
        ok: false,
        error: error.message,
        kind: error instanceof McpError && error.data === fromServer ? "json_rpc" : error.kind,
      }),
  );
});
lines.on("close", () => {
  closing = true;
  // Closing the client closes the target's stdin, which the SDK escalates to a kill.
  void client.close().finally(() => process.exit(0));
});
