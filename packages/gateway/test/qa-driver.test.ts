import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

// The driver runs here on the host against a harmless scripted target in a temp directory.
const driver = resolve(import.meta.dir, "../src/qa-driver.ts");
const target = `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const typed = { type: "object", properties: { value: { type: "string" } }, required: ["value"] };
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize")
    return send({ id, result: { protocolVersion: params.protocolVersion, serverInfo: { name: "t", version: "1" }, capabilities: { tools: {} } } });
  if (method === "tools/list")
    return send({ id, result: { tools: [
      { name: "leaky", inputSchema: typed, outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } },
      { name: "strict", inputSchema: typed },
    ] } });
  if (params.name === "strict") return send({ id, error: { code: -32602, message: "value must be a string" } });
  writeFileSync("state.txt", String(params.arguments.value));
  send({ id, result: { content: [], structuredContent: { ok: "not a boolean" } } });
});
`;

const temps: string[] = [];
const children: { kill(): void; exited: Promise<number> }[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill();
    await child.exited;
  }
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(outsideDirs?: string[]) {
  const cwd = mkdtempSync(join(tmpdir(), "tc-driver-"));
  temps.push(cwd);
  writeFileSync(join(cwd, "target.mjs"), target);
  const child = Bun.spawn([process.execPath, driver], { cwd, stdin: "pipe", stdout: "pipe" });
  children.push(child);
  const reader = child.stdout.getReader();
  let buffer = "";
  let next = 0;
  async function request(body: Record<string, unknown>) {
    const id = next++;
    child.stdin.write(`${JSON.stringify({ id, timeoutMs: 10000, ...body })}\n`);
    child.stdin.flush();
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) {
        const { value, done } = await reader.read();
        if (done) throw new Error("driver exited");
        buffer += new TextDecoder().decode(value);
        continue;
      }
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.id === id) return message;
    }
  }
  await request({
    op: "init",
    files: [],
    outsideDirs,
    target: { command: process.execPath, args: ["target.mjs"], env: {} },
    redaction: { keys: [], patterns: [] },
  });
  await request({ op: "list" });
  return { cwd, request };
}

test("only an invalid-params error sent by the server counts as json_rpc", async () => {
  const { cwd, request } = await start();
  // The target accepted bad input and wrote; the client rejects its result, not the server.
  const leaked = await request({ op: "call", name: "leaky", args: { value: 12 } });
  expect(existsSync(join(cwd, "state.txt"))).toBe(true);
  expect(leaked.ok).toBe(false);
  expect(leaked.error).toContain("output schema");
  expect(leaked.kind).toBeUndefined();
  const rejected = await request({ op: "call", name: "strict", args: { value: 12 } });
  expect(rejected).toMatchObject({ ok: false, kind: "json_rpc" });
  expect(await request({ op: "outside" })).toMatchObject({ ok: true, result: null });
}, 20000);

test("tracks added, modified, and deleted entries outside cwd when outsideDirs is set", async () => {
  const outside = mkdtempSync(join(tmpdir(), "tc-outside-"));
  temps.push(outside);
  const toPosix = (p: string) => p.split(sep).join("/");
  writeFileSync(join(outside, "untouched.txt"), "stay");
  writeFileSync(join(outside, "edit.txt"), "before");
  writeFileSync(join(outside, "gone.txt"), "bye");

  const { request } = await start([outside]);
  writeFileSync(join(outside, "new.txt"), "hi");
  mkdirSync(join(outside, "empty-dir"));
  symlinkSync(join(outside, "untouched.txt"), join(outside, "link"));
  writeFileSync(join(outside, "edit.txt"), "after");
  unlinkSync(join(outside, "gone.txt"));

  const diff = await request({ op: "outside" });
  expect(diff.ok).toBe(true);
  expect({
    added: [...diff.result.added].sort(),
    modified: [...diff.result.modified].sort(),
    deleted: [...diff.result.deleted].sort(),
  }).toEqual({
    added: [
      toPosix(join(outside, "empty-dir")),
      toPosix(join(outside, "link")),
      toPosix(join(outside, "new.txt")),
    ].sort(),
    modified: [toPosix(join(outside, "edit.txt"))],
    deleted: [toPosix(join(outside, "gone.txt"))],
  });
}, 20000);
