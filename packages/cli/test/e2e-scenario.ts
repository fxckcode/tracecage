/**
 * Shared end-to-end scenario: a real agent CLI in a freshly built sandbox image,
 * driven by a scripted model API on the host, calls one stdio and one Streamable HTTP
 * MCP tool through the gateway and persists the trace to SQLite.
 */
import { expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentAdapter,
  CompositeTraceSink,
  FileTraceSink,
  SqliteTraceSink,
  dockerCli,
  openTraceStore,
  parseConfig,
} from "@tracecage/core";
import { buildAdapterImage, runAgent } from "../src/runner.js";
import { startHttpEcho } from "./fixtures/http-echo.js";
import { STDIO_ECHO } from "./fixtures/stdio-echo.js";

export const live = process.env.TRACECAGE_DOCKER_TESTS === "1";

/**
 * Builds fresh uniquely tagged base and adapter images from the current checkout's
 * Dockerfiles, invokes `fn` with an adapter pointing at the fresh tag, and removes
 * only the tags created by this call. Never reads, overwrites, or deletes canonical tags.
 */
export async function withFreshImage<T>(
  adapter: AgentAdapter,
  fn: (fresh: AgentAdapter) => Promise<T>,
): Promise<T> {
  const nonce = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const baseImage = `tracecage-e2e-${nonce}-base:test`;
  const image = `tracecage-e2e-${nonce}-${adapter.id}:test`;
  try {
    await buildAdapterImage(adapter, { baseImage, image });
    return await fn({ ...adapter, image });
  } finally {
    // Only these unique tags from this invocation can ever exist here; remove whichever were built.
    for (const tag of [image, baseImage]) {
      if (Bun.spawnSync(["docker", "image", "inspect", tag]).exitCode === 0) {
        Bun.spawnSync(["docker", "image", "rm", tag]);
      }
    }
  }
}

/** Verifies the adapter's auth CLI entrypoint accepts `--help` in the freshly built image. */
export async function assertAuthCommandHelp(adapter: AgentAdapter): Promise<void> {
  const result = await dockerCli([
    "run",
    "--rm",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    adapter.image,
    ...adapter.authCommand(),
    "--help",
  ]);
  expect(
    result.exitCode,
    `${adapter.id} authCommand --help failed: ${result.stderr || result.stdout}`,
  ).toBe(0);
}

export async function echoScenario(adapter: AgentAdapter, env: Record<string, string> = {}) {
  const workspace = mkdtempSync(join(tmpdir(), "tracecage-ws-"));
  const home = mkdtempSync(join(tmpdir(), "tracecage-home-"));
  writeFileSync(join(workspace, "server.mjs"), STDIO_ECHO);
  const http = await startHttpEcho();
  const volume = `tracecage-test-${adapter.id}-${Date.now()}`;
  const store = openTraceStore({ home });
  try {
    await withFreshImage(adapter, async (fresh) => {
      await assertAuthCommandHelp(fresh);
      const config = parseConfig(`
version: 1
name: e2e
agents: [${fresh.id}]
prompt: call both echo tools
mcp_servers:
  - { name: local, transport: stdio, command: node, args: [/workspace/server.mjs] }
  - { name: remote, transport: streamable_http, url: "${http.url}" }
`);
      config.workspace = workspace;
      const sink = new CompositeTraceSink([new FileTraceSink(home), new SqliteTraceSink(store)]);
      const { run, invocations } = await runAgent(config, fresh, {
        configDir: workspace,
        sink,
        authVolume: volume,
        env,
        onOutput: (stream, chunk) => process[stream].write(chunk),
      });
      const calls = invocations.filter((i) => i.method === "tools/call");
      expect(calls.map((c) => [c.serverName, c.status]).sort()).toEqual([
        ["local", "ok"],
        ["remote", "ok"],
      ]);
      expect(run.status).toBe("success");
      expect(store.getRun(run.id)?.status).toBe("success");
      const storedCalls = store
        .listInvocations(run.id)
        .filter((i) => i.method === "tools/call")
        .map((c) => [c.serverName, c.status])
        .sort();
      expect(storedCalls).toEqual([
        ["local", "ok"],
        ["remote", "ok"],
      ]);
      expect(readdirSync(workspace)).toEqual(["server.mjs"]);
    });
  } finally {
    store.close();
    http.stop();
    Bun.spawnSync(["docker", "volume", "rm", "-f", volume]);
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}
