import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const SCRIPT_PATH = resolve(import.meta.dir, "../scripts/configure-required-checks.sh");

function resolveBash(): string {
  if (process.platform === "win32") {
    for (const candidate of [
      "C:\\Program Files\\Git\\bin\\bash.exe",
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return "bash";
}

interface StubConfig {
  protectionStatus?: number;
  protectionBody?: string;
  checksStatus?: number;
  checksBody?: string;
  checksStderr?: string;
  /** Persist PATCH updates to the stub state file so a second run observes updated state. */
  stateful?: boolean;
}

interface CallRecord {
  method: string;
  endpoint: string;
  body: string;
}

function runScript(args: string[], stub: StubConfig) {
  const dir = mkdtempSync(join(tmpdir(), "tracecage-gh-stub-"));
  const statePath = join(dir, "state.json");
  const logPath = join(dir, "calls.jsonl");
  const ghPath = join(dir, "gh");

  writeFileSync(
    statePath,
    JSON.stringify({
      protectionStatus: stub.protectionStatus ?? 200,
      protectionBody: stub.protectionBody ?? "{}",
      checksStatus: stub.checksStatus ?? 200,
      checksBody: stub.checksBody ?? '{"strict":false,"checks":[]}',
      checksStderr: stub.checksStderr ?? "",
      stateful: stub.stateful ?? false,
    }),
  );

  // Stub gh implemented via bash invoking bun so it behaves identically on Linux/macOS/Git Bash.
  const ghScript = `#!/usr/bin/env bash
set -euo pipefail
exec "${process.execPath.replaceAll("\\", "/")}" -e '
const fs = require("node:fs");
const args = process.argv.slice(1);
if (args[0] !== "api") {
  console.error("unexpected gh subcommand: " + args.join(" "));
  process.exit(1);
}
let method = "GET";
let endpoint = "";
let readStdin = false;
for (let i = 1; i < args.length; i++) {
  if (args[i] === "--method") {
    method = args[++i];
  } else if (args[i] === "--input") {
    readStdin = args[++i] === "-";
  } else if (args[i] === "--silent") {
    // ignore
  } else if (!args[i].startsWith("-")) {
    endpoint = args[i];
  }
}
const body = readStdin ? fs.readFileSync(0, "utf8").trim() : "";
const statePath = process.env.STUB_STATE;
const logPath = process.env.STUB_LOG;
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
fs.appendFileSync(logPath, JSON.stringify({ method, endpoint, body }) + "\\n");

if (method === "GET" && endpoint.endsWith("/protection")) {
  if (state.protectionStatus !== 200) {
    console.error("gh: Branch not protected (HTTP " + state.protectionStatus + ")");
    process.exit(1);
  }
  process.stdout.write(state.protectionBody);
  process.exit(0);
}

if (method === "GET" && endpoint.endsWith("/required_status_checks")) {
  if (state.checksStatus !== 200) {
    console.error(state.checksStderr || ("gh: Required status checks not enabled (HTTP " + state.checksStatus + ")"));
    process.exit(1);
  }
  process.stdout.write(state.checksBody);
  process.exit(0);
}

if (method === "PATCH" && endpoint.endsWith("/required_status_checks")) {
  if (state.stateful) {
    const updated = JSON.parse(body);
    state.checksStatus = 200;
    state.checksBody = JSON.stringify(updated);
    const prot = JSON.parse(state.protectionBody || "{}");
    if (prot && typeof prot === "object" && prot.required_status_checks) {
      prot.required_status_checks = updated;
      state.protectionBody = JSON.stringify(prot);
    }
    fs.writeFileSync(statePath, JSON.stringify(state));
  }
  process.stdout.write(body + "\\n");
  process.exit(0);
}

console.error("unsupported stub request: " + method + " " + endpoint);
process.exit(1);
' "$@"
`;

  writeFileSync(ghPath, ghScript, { mode: 0o755 });
  chmodSync(ghPath, 0o755);

  const invoke = (cmdArgs: string[]) => {
    const proc = Bun.spawnSync([resolveBash(), SCRIPT_PATH, ...cmdArgs], {
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
        STUB_STATE: statePath,
        STUB_LOG: logPath,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const calls: CallRecord[] = existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as CallRecord)
      : [];
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
      calls,
    };
  };

  return {
    invoke,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    runOnce: () => {
      try {
        return invoke(args);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

describe("scripts/configure-required-checks.sh", () => {
  test("dry-run by default uses PATCH, preserves existing checks, and makes no write API calls", () => {
    const res = runScript([], {
      protectionBody: JSON.stringify({
        required_status_checks: {
          strict: false,
          checks: [
            { context: "security-scan", app_id: 9999 },
            { context: "legacy-ci", app_id: null },
          ],
        },
      }),
    }).runOnce();

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("gh api --method PATCH");
    expect(res.stdout).not.toContain("--method PUT");
    expect(res.stdout).toContain("Dry run only.");

    const payloadMatch = res.stdout.match(/<<'JSON'\r?\n(.+)\r?\nJSON/);
    expect(payloadMatch).not.toBeNull();
    const payload = JSON.parse(payloadMatch?.[1] ?? "{}");
    expect(payload).toEqual({
      strict: true,
      checks: [
        { context: "security-scan", app_id: 9999 },
        { context: "legacy-ci" },
        { context: "check", app_id: 15368 },
      ],
    });

    // Only read-only GET calls occurred during dry-run.
    expect(res.calls.every((c) => c.method === "GET")).toBe(true);
  }, 15000);

  test("--apply merges existing checks via PATCH and is idempotent on repeat runs", () => {
    const harness = runScript(["--apply"], {
      protectionBody: "{}",
      checksBody: JSON.stringify({
        strict: false,
        checks: [{ context: "existing-check", app_id: 42 }],
      }),
      stateful: true,
    });
    try {
      const first = harness.invoke(["--apply"]);
      expect(first.exitCode).toBe(0);
      const patchesAfterFirst = first.calls.filter((c) => c.method === "PATCH");
      expect(patchesAfterFirst).toHaveLength(1);
      expect(patchesAfterFirst[0]?.endpoint).toBe(
        "repos/fxckcode/tracecage/branches/main/protection/required_status_checks",
      );
      expect(JSON.parse(patchesAfterFirst[0]?.body ?? "{}")).toEqual({
        strict: true,
        checks: [
          { context: "existing-check", app_id: 42 },
          { context: "check", app_id: 15368 },
        ],
      });

      const second = harness.invoke(["--apply"]);
      expect(second.exitCode).toBe(0);
      expect(second.stdout).toContain("No changes needed");
      // Second --apply performed zero additional PATCH calls.
      const patchesAfterSecond = second.calls.filter((c) => c.method === "PATCH");
      expect(patchesAfterSecond).toHaveLength(1);
    } finally {
      harness.cleanup();
    }
  }, 15000);

  test("handles protected branch with no required_status_checks enabled yet (404)", () => {
    const res = runScript(["--apply"], {
      protectionBody: '{"enforce_admins":{"enabled":true}}',
      checksStatus: 404,
      checksStderr: "gh: Required status checks not enabled (HTTP 404)",
    }).runOnce();

    expect(res.exitCode).toBe(0);
    const patches = res.calls.filter((c) => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(JSON.parse(patches[0]?.body ?? "{}")).toEqual({
      strict: true,
      checks: [{ context: "check", app_id: 15368 }],
    });
  }, 15000);

  test("fails without writing if branch protection does not exist", () => {
    const res = runScript(["--apply"], {
      protectionStatus: 404,
    }).runOnce();

    expect(res.exitCode).not.toBe(0);
    expect(res.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  }, 15000);

  test("fails without writing if required_status_checks GET returns a non-404 error", () => {
    const res = runScript(["--apply"], {
      protectionBody: "{}",
      checksStatus: 500,
      checksStderr: "gh: Internal Server Error (HTTP 500)",
    }).runOnce();

    expect(res.exitCode).not.toBe(0);
    expect(res.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  }, 15000);

  test("rejects unknown arguments with exit code 2", () => {
    const res = runScript(["--invalid"], {}).runOnce();
    expect(res.exitCode).toBe(2);
    expect(res.calls).toHaveLength(0);
  });

  test("enables strict without duplicating check when check already exists with strict=false", () => {
    const res = runScript(["--apply"], {
      protectionBody: JSON.stringify({
        required_status_checks: {
          strict: false,
          checks: [
            { context: "check", app_id: 15368 },
            { context: "lint", app_id: 15368 },
          ],
        },
      }),
    }).runOnce();

    expect(res.exitCode).toBe(0);
    const patches = res.calls.filter((c) => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(JSON.parse(patches[0]?.body ?? "{}")).toEqual({
      strict: true,
      checks: [
        { context: "check", app_id: 15368 },
        { context: "lint", app_id: 15368 },
      ],
    });
  }, 15000);

  test("preserves legacy contexts-only payloads", () => {
    const res = runScript([], {
      protectionBody: "{}",
      checksBody: JSON.stringify({
        strict: false,
        contexts: ["legacy-build", "legacy-test"],
      }),
    }).runOnce();

    expect(res.exitCode).toBe(0);
    const payloadMatch = res.stdout.match(/<<'JSON'\r?\n(.+)\r?\nJSON/);
    expect(JSON.parse(payloadMatch?.[1] ?? "{}")).toEqual({
      strict: true,
      checks: [
        { context: "legacy-build" },
        { context: "legacy-test" },
        { context: "check", app_id: 15368 },
      ],
    });
  }, 15000);
});
