import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { loadConfig } from "@tracecage/core";

const fixtures = resolve(import.meta.dir, "../../../fixtures");

describe("trace outcome scenarios", () => {
  for (const outcome of ["called", "tool-error", "no-call"]) {
    test(`${outcome} is a runnable local reference-server scenario`, () => {
      const config = loadConfig(join(fixtures, `outcomes/${outcome}.yaml`));
      expect(config.mcp_servers).toHaveLength(1);
      expect(config.mcp_servers[0]?.name).toBe("ref-stdio");
      expect(config.workspace).toBe(join(fixtures, "workspace"));
      expect(config.prompt.length).toBeGreaterThan(0);
    });
  }
});

import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { SqliteTraceSink, claudeAdapter, openTraceStore } from "@tracecage/core";
import { runAgent } from "../src/runner.js";
import { live } from "./e2e-scenario.js";

const scriptedAgent = join(fixtures, "outcomes/scripted-agent.mjs");

describe.skipIf(!live)("scripted outcomes through Docker and SQLite", () => {
  for (const outcome of ["called", "tool-error", "no-call"] as const) {
    test(outcome, async () => {
      const image = process.env.TRACECAGE_FIXTURE_IMAGE;
      if (!image) throw new Error("Set TRACECAGE_FIXTURE_IMAGE to an isolated base image tag");
      const temp = mkdtempSync(join(tmpdir(), "tracecage-outcomes-"));
      const volume = `tracecage-outcomes-${randomUUID()}`;
      const store = openTraceStore({ home: temp });
      try {
        const workspace = join(temp, "workspace");
        cpSync(join(fixtures, "workspace"), workspace, { recursive: true });
        const original = readFileSync(join(workspace, "src/hello.txt"), "utf8");
        const config = loadConfig(join(fixtures, `outcomes/${outcome}.yaml`));
        config.workspace = workspace;
        const adapter = {
          ...claudeAdapter,
          image,
          configFiles: () => [
            {
              path: "/tracecage/agent/scripted-agent.mjs",
              content: readFileSync(scriptedAgent, "utf8"),
            },
          ],
          runCommand: () => ["node", "/tracecage/agent/scripted-agent.mjs", outcome],
        };
        const { run } = await runAgent(config, adapter, {
          configDir: join(fixtures, "outcomes"),
          authVolume: volume,
          sink: new SqliteTraceSink(store),
        });
        const calls = store.listInvocations(run.id);
        expect(calls.some((call) => call.method === "tools/list")).toBe(true);
        const toolCalls = calls.filter((call) => call.method === "tools/call");
        if (outcome === "no-call") {
          expect(toolCalls).toHaveLength(0);
          expect(store.getRun(run.id)?.status).toBe("no_mcp_called");
        } else {
          expect(toolCalls).toHaveLength(1);
          expect(toolCalls[0]).toMatchObject(
            outcome === "called"
              ? { toolName: "echo", status: "ok" }
              : { toolName: "fail_tool", status: "error", errorClass: "tool" },
          );
          expect(store.getRun(run.id)?.status).toBe("success");
        }
        if (outcome === "called") {
          expect(store.getDiff(run.id)?.patch).toContain("+fixture change");
          expect(store.getDiff(run.id)?.files).toContainEqual({
            path: "src/hello.txt",
            status: "modified",
          });
        }
        expect(readFileSync(join(workspace, "src/hello.txt"), "utf8")).toBe(original);
      } finally {
        store.close();
        Bun.spawnSync(["docker", "volume", "rm", "-f", volume]);
        rmSync(temp, { recursive: true, force: true });
      }
    }, 300_000);
  }
});
