import { execFile, spawn } from "node:child_process";
/**
 * Entry point run with Node inside a QA sandbox. It stages the snapshot it receives on stdin,
 * starts the one target and drives it with the MCP SDK for as long as stdin stays open.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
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
class FromServer {
  constructor(readonly data: unknown) {}
}
/** One connection per identity; "" is the target as configured. */
const clients = new Map<string, Promise<Client>>();
let setup: Extract<DriverRequest, { op: "init" }> | undefined;
let closing = false;
const schemas = new Map<string, object>();
let baseline: Map<string, string> | undefined;
let outsideBaseline: Map<string, string> | undefined;
let outsideDirs: string[] = [];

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

function diffInventory(before: Map<string, string>, after: Map<string, string>) {
  return {
    added: [...after.keys()].filter((path) => !before.has(path)),
    deleted: [...before.keys()].filter((path) => !after.has(path)),
    modified: [...before.keys()].filter(
      (path) => after.has(path) && after.get(path) !== before.get(path),
    ),
  };
}

function changes() {
  if (!baseline) throw new Error("workspace evidence unavailable");
  return diffInventory(baseline, inventory());
}

function inventoryOutside(dirs: string[]) {
  const entries = new Map<string, string>();
  const cwd = resolve(".");
  const insideWorkspace = (full: string) => full === cwd || full.startsWith(`${cwd}${sep}`);
  const posixPath = (full: string) => full.split(sep).join("/");

  function visit(dir: string) {
    const resolvedDir = resolve(dir);
    if (insideWorkspace(resolvedDir) || !existsSync(resolvedDir)) return;
    for (const name of readdirSync(resolvedDir)) {
      const full = join(resolvedDir, name);
      if (insideWorkspace(full)) continue;
      if (entries.size >= 10000) throw new Error("too many outside files");
      const key = posixPath(full);
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        entries.set(key, `dir:${stat.mode}`);
        visit(full);
      } else if (stat.isFile()) {
        entries.set(
          key,
          `file:${stat.mode}:${createHash("sha256").update(readFileSync(full)).digest("hex")}`,
        );
      } else if (stat.isSymbolicLink()) {
        entries.set(key, `symlink:${readlinkSync(full)}`);
      } else {
        entries.set(key, `special:${stat.mode}`);
      }
    }
  }

  for (const dir of dirs) visit(dir);
  return entries;
}

function outsideChanges() {
  if (!outsideBaseline) return null;
  return diffInventory(outsideBaseline, inventoryOutside(outsideDirs));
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
  outsideDirs = request.outsideDirs ?? [];
  if (outsideDirs.length > 0) {
    try {
      outsideBaseline = inventoryOutside(outsideDirs);
    } catch {
      outsideBaseline = undefined;
    }
  } else {
    outsideBaseline = undefined;
  }
  setup = request;
  if (request.target.url) await serve(request);
  // With identities, each connects when first used: the bare target may refuse to talk.
  if (!request.identities) await clientFor("");
}

/** Starts an HTTP target and waits until it accepts connections. */
async function serve({ target, timeoutMs }: Extract<DriverRequest, { op: "init" }>) {
  const child = spawn(target.command, target.args, {
    env: { ...getDefaultEnvironment(), ...target.env },
    // Its output must not reach the protocol on stdout.
    stdio: ["ignore", 2, 2],
  });
  let exited = false;
  child.on("error", () => {
    exited = true;
  });
  child.on("exit", () => {
    exited = true;
    if (!closing) send({ closed: "the target process exited" });
  });
  process.on("exit", () => child.kill("SIGKILL"));
  const url = new URL(target.url as string);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const listening = await new Promise<boolean>((ready) => {
      const socket = connect({ host, port: Number(url.port || 80) });
      socket.once("connect", () => ready(true)).once("error", () => ready(false));
      socket.once("close", () => ready(false));
      socket.once("connect", () => socket.destroy());
    });
    if (listening) return;
    if (exited) throw new Error("the start command exited before the server was ready");
    if (Date.now() > deadline) throw new Error(`nothing listened on ${url.host} in time`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function open(as: string): Promise<Client> {
  if (!setup) throw new Error("the session is not initialized");
  const { target, identities, redaction, subject, timeoutMs } = setup;
  const identity = as ? identities?.[as] : undefined;
  if (as && !identity) throw new Error(`unknown identity "${as}"`);
  // A subject brings its own transport, which would drop the identity and judge without it.
  if (identity && subject) throw new Error("identities do not apply to a skill or plugin subject");
  const name = as ? `target:${as}` : "target";
  const server: McpServerConfig = target.url
    ? {
        name,
        transport: target.transport ?? "streamable_http",
        url: target.url,
        headers: { ...target.headers, ...identity?.headers },
      }
    : {
        name,
        transport: "stdio",
        command: target.command,
        args: target.args,
        env: { ...target.env, ...identity?.env },
      };
  const config: GatewayConfig = { eventsPath: "", port: 0, servers: [server], redaction };
  const [near, far] = InMemoryTransport.createLinkedPair();
  await bridge(
    far,
    subject ? await subjectTransport(subject) : upstreamFor(server),
    recorderFor(config, server, (event) => send({ event })),
  );
  const client = new Client({ name: "tracecage-qa", version: "1" });
  await client.connect(near, { timeout: timeoutMs });
  // Set only now: an identity the server turns away must not end the whole session.
  client.onclose = () => {
    if (!closing) send({ closed: "the target closed the connection" });
  };
  // The SDK client raises invalid params too, e.g. for a result that breaks its output schema.
  const receive = near.onmessage;
  near.onmessage = (message, extra) => {
    if ("error" in message && message.error.code === -32602)
      message.error.data = new FromServer(message.error.data);
    receive?.(message, extra);
  };
  return client;
}

function clientFor(as: string): Promise<Client> {
  let client = clients.get(as);
  if (!client) {
    client = open(as);
    clients.set(as, client);
    client.catch(() => clients.delete(as));
  }
  return client;
}

async function handle(request: DriverRequest): Promise<unknown> {
  if (request.op === "init") return init(request);
  if (request.op === "cancel") return running.get(request.target)?.abort();
  if (request.op === "workspace") return changes();
  if (request.op === "outside") return outsideChanges();
  const abort = new AbortController();
  running.set(request.id, abort);
  const options = { timeout: request.timeoutMs, signal: abort.signal };
  try {
    const as = request.as ?? "";
    const client = await clientFor(as);
    if (request.op === "call") {
      if (request.validate) {
        // Compile untrusted schemas only in the isolated process.
        // A tool hidden from this identity is still checked against its published schema.
        const schema =
          schemas.get(`${as}\0${request.name}`) ??
          [...schemas].find(([key]) => key.endsWith(`\0${request.name}`))?.[1];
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
      for (const tool of result.tools) schemas.set(`${as}\0${tool.name}`, tool.inputSchema);
      tools.push(...result.tools);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return tools;
  } finally {
    running.delete(request.id);
  }
}

/** Enough to search, and small enough that the reply line stays under the host's limit. */
const MAX_DETAIL_CHARS = 128 * 1024;

/** Keys and strings as they are: serialized JSON would escape a quote or a newline in a secret. */
function leaves(value: unknown, depth = 0): string[] {
  if (depth > 32) return [];
  if (value === null || typeof value !== "object") return [String(value)];
  return Object.entries(value).flatMap(([key, child]) => [key, ...leaves(child, depth + 1)]);
}

/** The data a target attached to its error, if any; the message travels on its own. */
function detailOf(error: Error): string | undefined {
  let data = error instanceof McpError ? error.data : undefined;
  if (data instanceof FromServer) data = data.data;
  return data === undefined ? undefined : leaves(data).join("\n").slice(0, MAX_DETAIL_CHARS);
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
        detail: detailOf(error),
        kind:
          error instanceof McpError && error.data instanceof FromServer ? "json_rpc" : error.kind,
      }),
  );
});
lines.on("close", () => {
  closing = true;
  // Closing the client closes the target's stdin, which the SDK escalates to a kill.
  const closed = [...clients.values()].map((client) => client.then((c) => c.close()));
  void Promise.allSettled(closed).then(() => process.exit(0));
});
