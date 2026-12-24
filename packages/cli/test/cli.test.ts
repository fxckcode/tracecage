import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "@tracecage/core";
import { createProgram } from "../src/index.js";
import { SAMPLE_CONFIG } from "../src/sample-config.js";

function run(args: string[]) {
  const program = createProgram();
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

describe("tracecage --help", () => {
  test("lists all six subcommands", () => {
    const program = createProgram();
    const names = program.commands.map((c) => c.name());
    for (const cmd of ["init", "auth", "run", "dashboard", "diff", "doctor"]) {
      expect(names).toContain(cmd);
    }
  });
});

describe("sample config", () => {
  test("SAMPLE_CONFIG parses", () => {
    expect(parseConfig(SAMPLE_CONFIG).version).toBe(1);
  });
});
