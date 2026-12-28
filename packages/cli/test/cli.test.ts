import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTraceStore, parseConfig } from "@tracecage/core";
import { createProgram } from "../src/index.js";
import { SAMPLE_CONFIG } from "../src/sample-config.js";

function run(args: string[], options?: Parameters<typeof createProgram>[0]) {
  const program = createProgram(options);
  program.exitOverride();
  program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
  process.exitCode = 0;
  return program
    .parseAsync(["bun", "tracecage", ...args])
    .then(() => process.exitCode ?? 0)
    .catch((e: { exitCode?: number }) => e.exitCode ?? 1)
    .finally(() => {
      // Left set, it becomes the exit status of `bun test` even when every test passes.
      process.exitCode = 0;
    });
}

describe("tracecage init", () => {
  test("writes a valid parseable tracecage.yaml", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tracecage-"));
    try {
      await run(["init", "--path", dir]);
      const config = parseConfig(readFileSync(join(dir, "tracecage.yaml"), "utf8"));
      expect(config.name).toBe("echo-smoke");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("writes a workspace whose MCP server answers the sample prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tracecage-"));
    try {
      await run(["init", "--path", dir]);
      const config = parseConfig(readFileSync(join(dir, "tracecage.yaml"), "utf8"));
      const [server] = config.mcp_servers;
      if (server?.transport !== "stdio") throw new Error("expected a stdio server");
      const request = (id: number, method: string, params: object) =>
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
      const proc = Bun.spawn([server.command, ...server.args], {
        cwd: join(dir, config.workspace),
        stdin: new Blob([
          request(1, "initialize", { protocolVersion: "2025-06-18" }),
          request(2, "tools/call", { name: "echo", arguments: { text: "hello" } }),
        ]),
        stdout: "pipe",
      });
      const replies = (await new Response(proc.stdout).text()).trim().split("\n");
      expect(await proc.exited).toBe(0);
      expect(JSON.parse(replies[1] ?? "").result.content).toEqual([
        { type: "text", text: "hello" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps a server the workspace already has, even with --force", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tracecage-"));
    try {
      await run(["init", "--path", dir]);
      const server = join(dir, "workspace", "echo-server.mjs");
      writeFileSync(server, "mine");
      expect(await run(["init", "--path", dir, "--force"])).toBe(0);
      expect(readFileSync(server, "utf8")).toBe("mine");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses to overwrite without --force", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tracecage-"));
    try {
      await run(["init", "--path", dir]);
      const code = await run(["init", "--path", dir]);
      expect(code).toBe(1);
      const code2 = await run(["init", "--path", dir, "--force"]);
      expect(code2).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("tracecage run --agents", () => {
  test("rejects unknown and out-of-scenario agents", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tracecage-"));
    try {
      await run(["init", "--path", dir]);
      const configPath = join(dir, "tracecage.yaml");
      rmSync(join(dir, "workspace"), { recursive: true });

      expect(await run(["run", "--config", configPath, "--agents", "bogus"])).toBe(1);
      expect(await run(["run", "--config", configPath, "--agents", "agy"])).toBe(1);
      // Valid selections pass agent validation and stop at the missing workspace.
      const errors: string[] = [];
      const original = console.error;
      console.error = (message: string) => errors.push(message);
      try {
        expect(await run(["run", "--config", configPath, "--agents", "claude"])).toBe(1);
      } finally {
        console.error = original;
      }
      expect(errors.join()).toContain("workspace is not a directory");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("tracecage remove", () => {
  function seed(home: string) {
    const store = openTraceStore({ home });
    const removed = store.createRun({
      id: "remove-me",
      agent: "claude",
      scenarioName: "echo-smoke",
      prompt: "call echo",
      workspaceSrc: "/tmp/workspace",
    });
    store.finishRun(removed.id, { status: "success", exitCode: 0 });
    const kept = store.createRun({
      id: "keep-me",
      agent: "codex",
      scenarioName: "echo-smoke",
      prompt: "call echo",
      workspaceSrc: "/tmp/workspace",
    });
    store.finishRun(kept.id, { status: "success", exitCode: 0 });
    for (const id of [removed.id, kept.id]) {
      mkdirSync(join(home, "runs", id), { recursive: true });
      writeFileSync(join(home, "runs", id, "run.json"), "{}\n");
    }
    store.close();
    return { removed, kept };
  }

  function captureConsole() {
    const lines: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (message?: unknown) => lines.push(String(message));
    console.error = (message?: unknown) => lines.push(String(message));
    return {
      lines,
      restore() {
        console.log = originalLog;
        console.error = originalError;
      },
    };
  }

  test("previews the trace and does not delete when confirmation is refused", async () => {
    const home = mkdtempSync(join(tmpdir(), "tracecage-cli-remove-"));
    const consoleCapture = captureConsole();
    try {
      const { removed } = seed(home);
      const code = await run(["remove", removed.id], {
        env: { TRACECAGE_HOME: home },
        confirmRemoval: async () => false,
      });
      expect(code).toBe(1);
      const output = consoleCapture.lines.join("\n");
      expect(output).toContain(removed.id);
      expect(output).toContain("echo-smoke");
      expect(output).toContain("success");
      expect(output).toContain(join(home, "runs", removed.id));
      expect(output).toContain("Aborted");

      const store = openTraceStore({ home });
      expect(store.getRun(removed.id)).not.toBeNull();
      store.close();
      expect(existsSync(join(home, "runs", removed.id))).toBe(true);
    } finally {
      consoleCapture.restore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("--yes is explicit confirmation and removes only the selected trace", async () => {
    const home = mkdtempSync(join(tmpdir(), "tracecage-cli-remove-"));
    const consoleCapture = captureConsole();
    try {
      const { removed, kept } = seed(home);
      const code = await run(["remove", removed.id, "--yes"], {
        env: { TRACECAGE_HOME: home },
      });
      expect(code).toBe(0);
      expect(consoleCapture.lines.join("\n")).toContain(`Removed trace ${removed.id}`);

      const store = openTraceStore({ home });
      expect(store.getRun(removed.id)).toBeNull();
      expect(store.getRun(kept.id)).not.toBeNull();
      store.close();
      expect(existsSync(join(home, "runs", removed.id))).toBe(false);
      expect(existsSync(join(home, "runs", kept.id))).toBe(true);

      consoleCapture.lines.length = 0;
      const repeat = await run(["remove", removed.id, "--yes"], {
        env: { TRACECAGE_HOME: home },
      });
      expect(repeat).toBe(1);
      expect(consoleCapture.lines.join("\n")).toContain("not found");
    } finally {
      consoleCapture.restore();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("tracecage --help", () => {
  test("lists all seven subcommands", () => {
    const program = createProgram();
    const names = program.commands.map((c) => c.name());
    for (const cmd of ["init", "auth", "run", "dashboard", "diff", "remove", "doctor"]) {
      expect(names).toContain(cmd);
    }
  });
});

describe("sample config", () => {
  test("SAMPLE_CONFIG parses", () => {
    expect(parseConfig(SAMPLE_CONFIG).version).toBe(1);
  });
});
