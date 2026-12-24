import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentAdapter,
  type TraceStore,
  claudeAdapter,
  codexAdapter,
  openTraceStore,
  parseConfig,
  resolveBundleMounts,
} from "../src/index.js";

const temps: string[] = [];
function tempdir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tracecage-bundle-"));
  temps.push(dir);
  return dir;
}
const stores: TraceStore[] = [];
function tempStore(): TraceStore {
  const store = openTraceStore({ home: tempdir() });
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of temps.splice(0)) {
    for (let i = 0; i < 10; i++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        Bun.sleepSync(50);
      }
    }
  }
});

function configWith(skills = true) {
  const dir = tempdir();
  if (skills) {
    mkdirSync(join(dir, "my-skill"), { recursive: true });
    writeFileSync(join(dir, "my-skill", "SKILL.md"), "# s\n");
    mkdirSync(join(dir, "my-plugin"), { recursive: true });
  }
  const config = parseConfig(`version: 1
name: t
agents: [claude]
prompt: x
skills:
  - { name: my-skill, path: ./my-skill }
plugins:
  - { name: my-plugin, path: ./my-plugin }
`);
  return { config, dir };
}

describe("resolveBundleMounts", () => {
  test("maps the same bundle onto each adapter's own paths", () => {
    const { config, dir } = configWith();
    expect(resolveBundleMounts(config, claudeAdapter, dir)).toEqual([
      { from: join(dir, "my-skill"), to: `${claudeAdapter.skillsMountPath}/my-skill` },
      { from: join(dir, "my-plugin"), to: `${claudeAdapter.pluginsMountPath}/my-plugin` },
    ]);
    const codex = resolveBundleMounts(config, codexAdapter, dir);
    expect(codex[0]?.to).toBe(`${codexAdapter.skillsMountPath}/my-skill`);
    expect(codex[0]?.to).not.toBe(claudeAdapter.skillsMountPath);
  });

  test("fails when a bundle path is missing or the agent lacks a mount path", () => {
    const { config, dir } = configWith();
    const skill = config.skills[0];
    if (skill) skill.path = "./gone";
    expect(() => resolveBundleMounts(config, claudeAdapter, dir)).toThrow("path not found");

    const bare = { ...claudeAdapter, skillsMountPath: undefined } as AgentAdapter;
    const { config: c2, dir: d2 } = configWith();
    expect(() => resolveBundleMounts(c2, bare, d2)).toThrow("does not support skills");
  });
});

describe("batch storage", () => {
  test("listBatches groups by batch_id and getBatch returns its runs", () => {
    const store = tempStore();
    const a = store.createRun({
      batchId: "b1",
      agent: "claude",
      scenarioName: "s",
      prompt: "p",
      workspaceSrc: "/w",
    });
    const b = store.createRun({
      batchId: "b1",
      agent: "codex",
      scenarioName: "s",
      prompt: "p",
      workspaceSrc: "/w",
    });
    store.createRun({ agent: "solo", scenarioName: "s", prompt: "p", workspaceSrc: "/w" });
    store.finishRun(a.id, { status: "success", exitCode: 0 });
    store.finishRun(b.id, { status: "error", exitCode: 1, errorClass: "container" });

    const batches = store.listBatches();
    expect(batches).toHaveLength(1);
    const batch = batches[0];
    expect(batch?.batchId).toBe("b1");
    expect(batch?.agents.sort()).toEqual(["claude", "codex"]);
    expect(batch?.runCount).toBe(2);
    expect(batch?.statusCounts).toEqual({ success: 1, error: 1, no_mcp_called: 0, running: 0 });

    expect(
      store
        .getBatch("b1")
        .map((r) => r.id)
        .sort(),
    ).toEqual([a.id, b.id].sort());
    expect(store.getBatch("nope")).toEqual([]);
  });
});
