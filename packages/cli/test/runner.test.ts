import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  ADAPTERS,
  AGENT_IDS,
  type Docker,
  type DockerOptions,
  FileTraceSink,
  agyAdapter,
  claudeAdapter,
  parseConfig,
} from "@tracecage/core";
import { authAgent, buildAdapterImage, ensureImage, runAgent } from "../src/runner.js";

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

  test("warns when a stdio MCP server uses an unpinned package runner", async () => {
    const { config, options } = scenario();
    config.mcp_servers = [
      { name: "loose", transport: "stdio", command: "npx", args: ["-y", "some-mcp"] },
      { name: "pinned", transport: "stdio", command: "npx", args: ["@scope/mcp@1.2.3"] },
      { name: "local", transport: "stdio", command: "node", args: ["server.mjs"] },
    ];
    const warnings: string[] = [];
    await runAgent(config, claudeAdapter, {
      ...options,
      docker: fakeDocker(),
      onWarning: (message) => warnings.push(message),
    });
    const runnerWarnings = warnings.filter((w) => w.includes("unpinned package runner"));
    expect(runnerWarnings).toHaveLength(1);
    expect(runnerWarnings[0]).toContain("loose");
  }, 60_000);
});

describe("buildAdapterImage and ensureImage", () => {
  test("buildAdapterImage builds base then adapter with custom BASE_IMAGE tag", async () => {
    const calls: { args: string[]; options?: DockerOptions }[] = [];
    const docker: Docker = async (args, options) => {
      calls.push({ args: [...args], options });
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const tag = await buildAdapterImage(
      agyAdapter,
      { baseImage: "tracecage-test-base:1", image: "tracecage-test-agy:1" },
      docker,
    );
    expect(tag).toBe("tracecage-test-agy:1");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args.slice(0, 3)).toEqual(["build", "-t", "tracecage-test-base:1"]);
    expect(calls[0]?.args[3]?.replaceAll(sep, "/")).toMatch(/\/docker\/base$/);
    expect(calls[1]?.args.slice(0, 5)).toEqual([
      "build",
      "-t",
      "tracecage-test-agy:1",
      "--build-arg",
      "BASE_IMAGE=tracecage-test-base:1",
    ]);
    expect(calls[1]?.args[5]?.replaceAll(sep, "/")).toMatch(/\/docker\/agy$/);
  });

  test("buildAdapterImage supports skipBase and reports build failures", async () => {
    const calls: string[][] = [];
    const docker: Docker = async (args) => {
      calls.push([...args]);
      return { exitCode: 1, stdout: "", stderr: "boom" };
    };
    await expect(
      buildAdapterImage(
        claudeAdapter,
        { baseImage: "custom-base:1", image: "custom-claude:1", skipBase: true },
        docker,
      ),
    ).rejects.toThrow("failed to build image custom-claude:1");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 5)).toEqual([
      "build",
      "-t",
      "custom-claude:1",
      "--build-arg",
      "BASE_IMAGE=custom-base:1",
    ]);
  });

  test("ensureImage skips building when canonical tag already exists", async () => {
    const calls: string[][] = [];
    const docker: Docker = async (args) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    await ensureImage(claudeAdapter, docker);
    expect(calls).toEqual([["image", "inspect", claudeAdapter.image]]);
  });

  test("ensureImage builds canonical base and adapter when image is missing", async () => {
    const calls: string[][] = [];
    const docker: Docker = async (args) => {
      calls.push([...args]);
      return { exitCode: args[0] === "image" ? 1 : 0, stdout: "", stderr: "" };
    };
    await ensureImage(claudeAdapter, docker);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual(["image", "inspect", claudeAdapter.image]);
    expect(calls[1]?.slice(0, 3)).toEqual(["build", "-t", "tracecage/base"]);
    expect(calls[2]?.slice(0, 5)).toEqual([
      "build",
      "-t",
      claudeAdapter.image,
      "--build-arg",
      "BASE_IMAGE=tracecage/base",
    ]);
  });
});

describe("authAgent isolation", () => {
  test("mounts only the adapter auth volume and runs authCommand interactively", async () => {
    const hostHome = homedir().replaceAll(sep, "/");
    for (const id of AGENT_IDS) {
      const adapter = ADAPTERS[id];
      const calls: { args: string[]; options?: DockerOptions }[] = [];
      const docker: Docker = async (args, options) => {
        calls.push({ args: [...args], options });
        return { exitCode: args[0] === "run" ? 0 : 0, stdout: "", stderr: "" };
      };
      const code = await authAgent(adapter, docker);
      expect(code).toBe(0);
      const runCall = calls.find((c) => c.args[0] === "run");
      expect(runCall).toBeDefined();
      expect(runCall?.options?.inherit).toBe(true);
      const args = runCall?.args ?? [];
      expect(args).toContain("-it");
      expect(args).toContain("--rm");
      expect(args).toContain("--cap-drop");
      expect(args).toContain("ALL");
      expect(args).toContain("no-new-privileges");
      const mounts = args.filter((_, i) => args[i - 1] === "-v");
      expect(mounts).toEqual([`${adapter.authVolume}:${adapter.authMountPath}`]);
      expect(args.join(" ")).not.toContain("docker.sock");
      expect(args.join(" ").replaceAll(sep, "/")).not.toContain(hostHome);
      const command = adapter.authCommand();
      expect(args.slice(-command.length)).toEqual(command);
    }
  });
});
