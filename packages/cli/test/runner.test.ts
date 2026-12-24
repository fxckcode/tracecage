import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Docker, FileTraceSink, claudeAdapter, parseConfig } from "@tracecage/core";
import { runAgent } from "../src/runner.js";

const call = { serverName: "a", method: "tools/call", toolName: "echo" };
// A gateway killed mid-write leaves the last line incomplete.
const EVENTS = `${JSON.stringify(call)}\n{"serverName":"a","meth`;

function fakeDocker({ diffFails = false } = {}): Docker {
  return async (args) => {
    if (args[0] === "cp" && args[1]?.includes(":/tracecage/out")) {
      writeFileSync(join(args[2] as string, "mcp-events.jsonl"), EVENTS);
    }
    if (args[0] !== "run") return { exitCode: 0, stdout: "", stderr: "" };
    return diffFails
      ? { exitCode: 1, stdout: "", stderr: "diff exploded" }
      : { exitCode: 0, stdout: "A\tnew\n---tracecage-patch---\n", stderr: "" };
  };
}

function scenario() {
  const workspace = mkdtempSync(join(tmpdir(), "tracecage-ws-"));
  const config = parseConfig("version: 1\nname: n\nagents: [claude]\nprompt: p");
  config.workspace = workspace;
  const home = mkdtempSync(join(tmpdir(), "tracecage-home-"));
  const saved = (file: string) => {
    const [id] = readdirSync(join(home, "runs"));
    return readFileSync(join(home, "runs", id as string, file), "utf8");
  };
  return { config, options: { configDir: workspace, sink: new FileTraceSink(home) }, saved };
}

describe("runAgent trace persistence", () => {
  test("keeps complete events and the diff when the last line is truncated", async () => {
    const { config, options, saved } = scenario();
    const outcome = await runAgent(config, claudeAdapter, { ...options, docker: fakeDocker() });
    expect(outcome.invocations.map((i) => i.toolName)).toEqual(["echo"]);
    expect(saved("invocations.jsonl").trim()).toBe(JSON.stringify(call));
    expect(JSON.parse(saved("diff.json")).filesAdded).toBe(1);
  }, 60_000);

  test("saves the invocations even when the sandbox fails after the agent ran", async () => {
    const { config, options, saved } = scenario();
    const docker = fakeDocker({ diffFails: true });
    await expect(runAgent(config, claudeAdapter, { ...options, docker })).rejects.toThrow(
      "diff exploded",
    );
    expect(saved("invocations.jsonl").trim()).toBe(JSON.stringify(call));
    expect(JSON.parse(saved("run.json")).status).toBe("error");
  }, 60_000);
});

describe("runAgent output persistence", () => {
  test("stores agent output redacted, even when a secret is split across chunks", async () => {
    const { config, options } = scenario();
    config.mcp_servers = [
      { name: "a", transport: "stdio", command: "bun", args: [], env: { KEY: "hunter2-value" } },
    ];
    const events: string[] = [];
    const docker: Docker = async (args, run) => {
      if (args[0] === "start" && args[1] === "-a") {
        run?.onOutput?.("stdout", "key is hunter2-");
        run?.onOutput?.("stdout", "value\nsk-abcdefghijklmnop123 tail");
      }
      return { exitCode: 0, stdout: "\n---tracecage-patch---\n", stderr: "" };
    };
    const sink = Object.assign(options.sink, {
      saveEvent: (_: string, event: { message: string }) => events.push(event.message),
    });
    await runAgent(config, claudeAdapter, { ...options, sink, docker });
    expect(events.join("")).toBe("key is [REDACTED]\n[REDACTED] tail");
  }, 60_000);
});
