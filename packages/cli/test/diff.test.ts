import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TraceStore, openTraceStore } from "@tracecage/core";
import { createProgram } from "../src/index.js";

const temps: string[] = [];
const stores: TraceStore[] = [];

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tracecage-diff-cli-"));
  temps.push(dir);
  return dir;
}

function open(home: string): TraceStore {
  const store = openTraceStore({ home });
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of temps.splice(0)) {
    for (let i = 0; i < 30; i++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        Bun.sleepSync(50);
      }
    }
  }
});

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...parts: unknown[]) => stdout.push(parts.map(String).join(" "));
  console.error = (...parts: unknown[]) => stderr.push(parts.map(String).join(" "));
  process.exitCode = 0;
  try {
    const program = createProgram();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    try {
      await program.parseAsync(["bun", "tracecage", ...args]);
    } catch (error) {
      return {
        code: (error as { exitCode?: number }).exitCode ?? 1,
        stdout: stdout.join("\n"),
        stderr: stderr.join("\n"),
      };
    }
    return { code: process.exitCode ?? 0, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.exitCode = 0;
  }
}

async function withHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.TRACECAGE_HOME;
  process.env.TRACECAGE_HOME = home;
  try {
    return await fn();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, "TRACECAGE_HOME");
    else process.env.TRACECAGE_HOME = previous;
  }
}

function seedRun(home: string) {
  const store = open(home);
  const run = store.createRun({
    id: "run-diff",
    agent: "claude",
    scenarioName: "fixture-smoke",
    prompt: "p",
    workspaceSrc: "/w",
  });
  store.finishRun(run.id, { status: "success", exitCode: 0 });
  return run;
}

const TEXT_PATCH = [
  "diff --git a/added.txt b/added.txt",
  "new file mode 100644",
  "index 0000000..1111111",
  "--- /dev/null",
  "+++ b/added.txt",
  "@@ -0,0 +1 @@",
  "+added",
  "diff --git a/modified.txt b/modified.txt",
  "index 2222222..3333333 100644",
  "--- a/modified.txt",
  "+++ b/modified.txt",
  "@@ -1 +1 @@",
  "-old",
  "+new",
  "diff --git a/deleted.txt b/deleted.txt",
  "deleted file mode 100644",
  "index 4444444..0000000",
  "--- a/deleted.txt",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-deleted",
  "",
].join("\n");

describe("tracecage diff", () => {
  test("prints counts, paths, and stored text changes without Docker", async () => {
    const home = tempHome();
    const run = seedRun(home);
    open(home).saveDiff(run.id, {
      files: [
        { path: "added.txt", status: "added" },
        { path: "modified.txt", status: "modified" },
        { path: "deleted.txt", status: "deleted" },
      ],
      patch: TEXT_PATCH,
    });

    const result = await withHome(home, () => runCli(["diff", run.id]));
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("+1 added");
    expect(result.stdout).toContain("~1 modified");
    expect(result.stdout).toContain("-1 deleted");
    expect(result.stdout).toContain("added.txt");
    expect(result.stdout).toContain("modified.txt");
    expect(result.stdout).toContain("deleted.txt");
    expect(result.stdout).not.toContain("\n/dev/null\n");
    expect(result.stdout).toContain("-old");
    expect(result.stdout).toContain("+new");
  });

  test("treats an empty stored diff as success", async () => {
    const home = tempHome();
    const run = seedRun(home);
    open(home).saveDiff(run.id, { files: [], patch: "" });

    const result = await withHome(home, () => runCli(["diff", run.id]));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("+0 added");
    expect(result.stdout).toContain("No files changed");
  });

  test("omits binary patch payloads while still listing the file", async () => {
    const home = tempHome();
    const run = seedRun(home);
    const binaryPatch = [
      "diff --git a/blob.bin b/blob.bin",
      "new file mode 100644",
      "index 0000000..1111111",
      "GIT binary patch",
      "literal 12",
      "zcmV+zT8~1y~H;8ivU+8",
      "",
    ].join("\n");
    open(home).saveDiff(run.id, {
      files: [{ path: "blob.bin", status: "added" }],
      patch: binaryPatch,
    });

    const result = await withHome(home, () => runCli(["diff", run.id]));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("blob.bin");
    expect(result.stdout).toContain("[binary patch omitted]");
    expect(result.stdout).not.toContain("zcmV+zT8~1y~H;8ivU+8");
  });

  test("fails actionably for an unknown run", async () => {
    const home = tempHome();
    const result = await withHome(home, () => runCli(["diff", "missing-run"]));
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('run not found: "missing-run"');
    expect(result.stderr).toContain("TRACECAGE_HOME");
  });

  test("fails actionably when a run has no stored diff", async () => {
    const home = tempHome();
    const run = seedRun(home);
    const result = await withHome(home, () => runCli(["diff", run.id]));
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("no workspace diff recorded");
    expect(result.stderr).toContain("unavailable");
  });
});
