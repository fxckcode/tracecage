import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Docker, type McpInvocation, claudeAdapter, parseConfig } from "@tracecage/core";
import { runAgent } from "../src/runner.js";

const line = (toolName: string) =>
  `${JSON.stringify({ serverName: "a", method: "tools/call", toolName })}\n`;

/**
 * The agent stays "running" while the event log grows. Each step is the whole log as a
 * copy taken at that moment would see it; the agent exits once all steps were copied.
 */
function liveDocker(steps: string[], { exitCode = 0, copyFails = 0 } = {}) {
  let copies = 0;
  let exit: (() => void) | undefined;
  const state = { exited: false };
  const docker: Docker = async (args) => {
    if (args[0] === "start" && args[1] === "-a" && args[2]?.startsWith("tracecage-run-")) {
      await new Promise<void>((resolve) => {
        exit = resolve;
      });
      state.exited = true;
      return { exitCode, stdout: "", stderr: "" };
    }
    if (args[0] === "cp" && args[1]?.includes(":/tracecage/out")) {
      const step = copies++;
      if (step < copyFails) return { exitCode: 1, stdout: "", stderr: "busy" };
      writeFileSync(
        join(args[2] as string, "mcp-events.jsonl"),
        steps[Math.min(step - copyFails, steps.length - 1)] as string,
      );
      // One extra copy of the last step proves that re-reading stores nothing twice.
      if (step >= copyFails + steps.length) setTimeout(() => exit?.(), 0);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (args[0] !== "run") return { exitCode: 0, stdout: "", stderr: "" };
    return { exitCode: 0, stdout: "\n---tracecage-patch---\n", stderr: "" };
  };
  return { docker, state };
}

async function run(steps: string[], behaviour?: Parameters<typeof liveDocker>[1]) {
  const workspace = mkdtempSync(join(tmpdir(), "tracecage-live-"));
  const config = parseConfig("version: 1\nname: n\nagents: [claude]\nprompt: p");
  config.workspace = workspace;
  const { docker, state } = liveDocker(steps, behaviour);
  const stored: { tool: string | undefined; beforeExit: boolean }[] = [];
  const warnings: string[] = [];
  const sink = {
    saveRun: () => {},
    saveDiff: () => {},
    saveInvocation: (_: string, invocation: McpInvocation) =>
      stored.push({ tool: invocation.toolName, beforeExit: !state.exited }),
  };
  const outcome = await runAgent(config, claudeAdapter, {
    configDir: workspace,
    docker,
    sink,
    livePollMs: 5,
    onWarning: (message) => warnings.push(message),
  });
  return { outcome, stored, warnings };
}

describe("live MCP events", () => {
  test("stores each event once while the agent is still running", async () => {
    const { outcome, stored } = await run([line("one"), line("one") + line("two")]);
    expect(stored).toEqual([
      { tool: "one", beforeExit: true },
      { tool: "two", beforeExit: true },
    ]);
    expect(outcome.invocations.map((i) => i.toolName)).toEqual(["one", "two"]);
    expect(outcome.run.status).toBe("success");
  }, 60_000);

  test("waits for the rest of a partial line", async () => {
    const second = line("two");
    const { stored, warnings } = await run([
      line("one") + second.slice(0, 12),
      line("one") + second,
    ]);
    expect(stored.map((s) => s.tool)).toEqual(["one", "two"]);
    expect(warnings).toEqual([]);
  }, 60_000);

  test("keeps events from a killed agent and reports the cut line once", async () => {
    const { outcome, stored, warnings } = await run([`${line("one")}{"serv`], { exitCode: 137 });
    expect(stored.map((s) => s.tool)).toEqual(["one"]);
    expect(warnings).toEqual(["skipped 1 unreadable MCP event line(s)"]);
    expect(outcome.run.status).toBe("error");
  }, 60_000);

  test("keeps running when a live copy fails", async () => {
    const { stored } = await run([line("one")], { copyFails: 2 });
    expect(stored).toEqual([{ tool: "one", beforeExit: true }]);
  }, 60_000);
});
