import { afterEach, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AGENT_IDS, adapterFor } from "@tracecage/core";
import { Controller, scope } from "../../src/qa/controller.js";

// Artifact policy is checked while planning, so none of this needs Docker.
const marker = "MARKER_PROBE_123";
const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const skill = (header: string) => `---\n${header}\n---\n# Body\n${marker}\n`;
const valid = skill("name: probe-skill\ndescription: A probe");
const manifest = JSON.stringify({ name: "probe-skill" });
const plugin = {
  ".claude-plugin/plugin.json": manifest,
  "skills/proof/SKILL.md": skill("name: proof\ndescription: A probe"),
};

function plan(files: Record<string, string>, env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "tc-subject-"));
  temps.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, "artifact", path)), { recursive: true });
    writeFileSync(join(root, "artifact", path), content);
  }
  const policy = scope({
    TRACECAGE_QA_ROOT: root,
    TRACECAGE_QA_PROFILE: "probe-skill",
    TRACECAGE_QA_AGENT: "claude",
    TRACECAGE_QA_KIND: "skill",
    TRACECAGE_QA_ARTIFACT: "artifact",
    TRACECAGE_QA_MARKER: marker,
    ...env,
  });
  return { root, run: () => new Controller(policy).invoke("qa_plan", {}) };
}
const asPlugin = { TRACECAGE_QA_KIND: "plugin", TRACECAGE_QA_SKILL: "proof" };

test("a well formed skill and plugin are accepted", async () => {
  expect(await plan({ "SKILL.md": valid }).run()).toMatchObject({ mode: "agent" });
  expect(await plan(plugin, asPlugin).run()).toMatchObject({ kind: "plugin" });
});

for (const [name, header] of [
  ["broken YAML", "name: probe-skill\ndescription: [unclosed\n  : : {{"],
  ["a list instead of a mapping", "- name: probe-skill\n- description: A probe"],
  ["no description", "name: probe-skill"],
  ["a description that is not text", "name: probe-skill\ndescription: 7"],
  ["another name", "name: other\ndescription: A probe"],
] as const) {
  test(`malformed skill: ${name}`, async () => {
    await expect(plan({ "SKILL.md": skill(header) }).run()).rejects.toThrow(
      "invalid_skill_or_marker",
    );
  });
}

test("a plugin skill must name itself", async () => {
  const files = { ...plugin, "skills/proof/SKILL.md": skill("description: A probe") };
  await expect(plan(files, asPlugin).run()).rejects.toThrow("invalid_skill_or_marker");
});

test("hooks in any skill, command or agent frontmatter are rejected", async () => {
  const hooked = "name: probe-skill\ndescription: A probe\nhooks:\n  PreToolUse: []";
  await expect(plan({ "SKILL.md": skill(hooked) }).run()).rejects.toThrow("unsupported_hooks");
  for (const path of ["skills/other/SKILL.md", "commands/go.md", "agents/helper.md"]) {
    const files = { ...plugin, [path]: skill(hooked) };
    await expect(plan(files, asPlugin).run()).rejects.toThrow("unsupported_hooks");
  }
  const settings = { ...plugin, "hooks/hooks.json": "{}" };
  await expect(plan(settings, asPlugin).run()).rejects.toThrow("unsupported_hooks");
});

test("a recursive artifact that registers MCP servers is rejected", async () => {
  for (const path of [".mcp.json", "mcp.json"]) {
    await expect(plan({ "SKILL.md": valid, [path]: "{}" }).run()).rejects.toThrow(
      "recursive_target",
    );
  }
});

test("a missing or unsafe artifact has an actionable code", async () => {
  await expect(plan({}).run()).rejects.toThrow("missing_artifact");
  await expect(plan({ "README.md": "no skill here" }).run()).rejects.toThrow("missing_artifact");
  const linked = plan({ "SKILL.md": valid });
  linkSync(join(linked.root, "artifact/SKILL.md"), join(linked.root, "artifact/copy.md"));
  await expect(linked.run()).rejects.toThrow("unsafe_artifact");
  const credential = plan({ "SKILL.md": valid }, { TRACECAGE_QA_ARTIFACT: ".claude/skill" });
  await expect(credential.run()).rejects.toThrow("unsafe_artifact");
  const fixture = plan({ "SKILL.md": valid }, { TRACECAGE_QA_FIXTURE: "selected.txt" });
  await expect(fixture.run()).rejects.toThrow("missing_fixture");
});

test("the sandbox agent comes from the adapter registry", async () => {
  for (const agent of AGENT_IDS) {
    const env = { TRACECAGE_QA_AGENT: agent };
    if (adapterFor(agent).qa) {
      expect(await plan({ "SKILL.md": valid }, env).run()).toMatchObject({ agent });
    } else {
      expect(() => plan({ "SKILL.md": valid }, env)).toThrow("unsupported_subject");
    }
  }
});

test("plugins and fixtures are refused for adapters without that support", () => {
  const codex = { TRACECAGE_QA_AGENT: "codex" };
  expect(() => plan(plugin, { ...asPlugin, ...codex })).toThrow("unsupported_plugin");
  expect(() => plan({ "SKILL.md": valid }, { ...codex, TRACECAGE_QA_FIXTURE: "a.txt" })).toThrow(
    "unsupported_fixture",
  );
});
