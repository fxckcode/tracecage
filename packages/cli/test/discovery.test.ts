import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type AdapterContext,
  type AgentAdapter,
  FileTraceSink,
  agyAdapter,
  claudeAdapter,
  codexAdapter,
  dockerCli,
  dockerOk,
  opencodeAdapter,
  parseConfig,
  runSandbox,
} from "@tracecage/core";
import { ensureImage, runAgent } from "../src/runner.js";
import { live } from "./e2e-scenario.js";
import { anthropicModel, chatModel, responsesModel } from "./fixtures/fake-model.js";
import { startHttpEcho } from "./fixtures/http-echo.js";

const fixtureDir = resolve(import.meta.dir, "../../../fixtures/discovery");

const markers = {
  skillDiscovered: "TRACECAGE_SKILL_DISCOVERED_49",
  skillInvoked: "TRACECAGE_SKILL_INVOKED_49",
  pluginDiscovered: "TRACECAGE_PLUGIN_DISCOVERED_49",
  pluginInvoked: "TRACECAGE_PLUGIN_INVOKED_49",
};

describe("skill and plugin discovery fixtures", () => {
  test("the shared skill separates discovery metadata from invocation instructions", () => {
    const skill = readFileSync(join(fixtureDir, "skill/SKILL.md"), "utf8");
    expect(skill).toContain("name: tracecage-skill-proof-49");
    expect(skill).toContain(markers.skillDiscovered);
    expect(skill).toContain(markers.skillInvoked);
    expect(skill.indexOf(markers.skillDiscovered)).toBeLessThan(
      skill.indexOf(markers.skillInvoked),
    );
  });

  test("native plugin fixtures carry separate discovery and invocation markers", () => {
    const claudeManifest = JSON.parse(
      readFileSync(join(fixtureDir, "claude-plugin/.claude-plugin/plugin.json"), "utf8"),
    );
    const codexManifest = JSON.parse(
      readFileSync(join(fixtureDir, "codex-plugin/.codex-plugin/plugin.json"), "utf8"),
    );
    const agyManifest = JSON.parse(
      readFileSync(join(fixtureDir, "agy-plugin/plugin.json"), "utf8"),
    );
    expect(claudeManifest.name).toBe("tracecage-plugin-proof-49");
    expect(codexManifest.name).toBe("tracecage-plugin-proof-49");
    expect(agyManifest.name).toBe("tracecage-plugin-proof-49");
    for (const path of [
      "claude-plugin/skills/proof/SKILL.md",
      "codex-plugin/skills/proof/SKILL.md",
      "agy-plugin/skills/tracecage-agy-plugin-proof-49/SKILL.md",
    ]) {
      const skill = readFileSync(join(fixtureDir, path), "utf8");
      expect(skill).toContain(markers.pluginDiscovered);
      expect(skill).toContain(markers.pluginInvoked);
    }
  });
});

function shortId() {
  return randomUUID().replaceAll("-", "").slice(0, 12);
}

/** Give every test run its own image alias; cleanup removes only that alias. */
async function uniqueImage(adapter: AgentAdapter, label: string) {
  await ensureImage(adapter);
  const image = `tracecage-discovery-${label}-${shortId()}:local`;
  await dockerOk(dockerCli, ["tag", adapter.image, image]);
  return image;
}

async function seedProfile(image: string, volume: string) {
  await dockerOk(dockerCli, ["volume", "create", volume]);
  const result = await dockerCli([
    "run",
    "--rm",
    "--user",
    "root",
    "-v",
    `${volume}:/profile`,
    image,
    "sh",
    "-c",
    "printf profile-preserved > /profile/tracecage-sentinel && chown -R node:node /profile",
  ]);
  if (result.exitCode !== 0) throw new Error(`failed to seed profile: ${result.stderr}`);
}

async function expectProfileSurvives(image: string, volume: string) {
  const result = await dockerCli([
    "run",
    "--rm",
    "-v",
    `${volume}:/profile`,
    image,
    "cat",
    "/profile/tracecage-sentinel",
  ]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.trim()).toBe("profile-preserved");
}

async function removeOwned(args: string[]) {
  let result = await dockerCli(args);
  for (let attempt = 0; result.exitCode !== 0 && attempt < 20; attempt += 1) {
    await Bun.sleep(250);
    result = await dockerCli(args);
  }
  if (result.exitCode !== 0) {
    throw new Error(`cleanup failed: docker ${args.join(" ")}: ${result.stderr.trim()}`);
  }
}

async function removeOwnedResources(resources: string[][]) {
  const results = await Promise.allSettled(resources.map((args) => removeOwned(args)));
  const failed = results.filter((result) => result.status === "rejected");
  if (failed.length) {
    throw new Error(
      failed.map((result) => (result as PromiseRejectedResult).reason.message).join("\n"),
    );
  }
}

function modelFor(kind: string, requests: string[]) {
  const observe = (body: unknown) => requests.push(JSON.stringify(body));
  if (kind === "claude") {
    return anthropicModel(
      [
        { name: "Skill", input: { skill: "tracecage-skill-proof-49" } },
        { name: "Skill", input: { skill: "tracecage-plugin-proof-49:proof" } },
      ],
      observe,
    );
  }
  if (kind === "codex") return responsesModel([], observe);
  return chatModel([{ name: "skill", input: { name: "tracecage-skill-proof-49" } }], observe);
}

function withFakeModel(kind: string, base: AgentAdapter, image: string, modelUrl: string) {
  const adapter: AgentAdapter = { ...base, image };
  if (kind === "codex") {
    return {
      ...adapter,
      configFiles: (ctx: AdapterContext) =>
        base.configFiles(ctx).map((file) =>
          file.path.endsWith("config.toml")
            ? {
                ...file,
                content: `model = "gpt-5-codex"\nmodel_provider = "fake"\n${file.content}\n[model_providers.fake]\nname = "fake"\nbase_url = "${modelUrl}/v1"\nwire_api = "responses"\n`,
              }
            : file,
        ),
    };
  }
  if (kind === "opencode") {
    return {
      ...adapter,
      configFiles: (ctx: AdapterContext) =>
        base.configFiles(ctx).map((file) => ({
          ...file,
          content: JSON.stringify({
            ...JSON.parse(file.content),
            model: "fake/test",
            small_model: "fake/test",
            provider: {
              fake: {
                npm: "@ai-sdk/openai-compatible",
                options: { baseURL: `${modelUrl}/v1`, apiKey: "test-key" },
                models: { test: { tool_call: true } },
              },
            },
          }),
        })),
    };
  }
  return adapter;
}

function expectPositiveEvidence(kind: string, requests: string[]) {
  const text = requests.join("\n");
  expect(requests.length).toBeGreaterThan(0);
  if (kind === "claude") {
    expect(text).toContain(`- tracecage-skill-proof-49: ${markers.skillDiscovered}`);
    expect(text).toContain(`- tracecage-plugin-proof-49:proof: ${markers.pluginDiscovered}`);
    expect(text).toContain(markers.skillInvoked);
    expect(text).toContain(markers.pluginInvoked);
  } else if (kind === "codex") {
    expect(text).toContain("- tracecage-skill-proof-49: (file: r0/");
    expect(text).toContain(
      "- tracecage-plugin-proof-49:tracecage-codex-plugin-proof-49: (file: r2/",
    );
    expect(text).toContain(markers.skillInvoked);
    expect(text).toContain(markers.pluginInvoked);
  } else {
    expect(text).toContain("<name>tracecage-skill-proof-49</name>");
    expect(text).toContain(markers.skillDiscovered);
    expect(text).toContain(markers.skillInvoked);
  }
}

function expectNoCarryover(kind: string, requests: string[]) {
  const text = requests.join("\n");
  expect(requests.length).toBeGreaterThan(0);
  for (const marker of Object.values(markers)) expect(text).not.toContain(marker);
  if (kind === "claude") {
    expect(text).not.toContain("- tracecage-skill-proof-49:");
    expect(text).not.toContain("- tracecage-plugin-proof-49:proof:");
  } else if (kind === "codex") {
    expect(text).not.toContain("- tracecage-skill-proof-49: (file: r0/");
    expect(text).not.toContain(
      "- tracecage-plugin-proof-49:tracecage-codex-plugin-proof-49: (file: r2/",
    );
  } else {
    expect(text).not.toContain("<name>tracecage-skill-proof-49</name>");
  }
}

async function discoveryProof(kind: "claude" | "codex" | "opencode") {
  const base = { claude: claudeAdapter, codex: codexAdapter, opencode: opencodeAdapter }[kind];
  const temp = mkdtempSync(join(tmpdir(), `tracecage-discovery-${kind}-`));
  const volume = `tracecage-discovery-${kind}-${shortId()}`;
  const requests: string[] = [];
  const model = modelFor(kind, requests);
  const http = await startHttpEcho();
  const image = await uniqueImage(base, kind);
  try {
    await seedProfile(image, volume);
    const workspace = join(temp, "workspace");
    mkdirSync(workspace);
    const hostFile = join(workspace, "original.txt");
    writeFileSync(hostFile, "host unchanged\n");

    const plugin =
      kind === "claude" ? "claude-plugin" : kind === "codex" ? "codex-plugin" : undefined;
    const prompt =
      kind === "claude"
        ? "Run the TraceCage skill and plugin discovery proofs."
        : kind === "codex"
          ? "$tracecage-skill-proof-49 $tracecage-plugin-proof-49:tracecage-codex-plugin-proof-49"
          : "Use the tracecage-skill-proof-49 skill.";
    const config = parseConfig(`version: 1
name: discovery-proof-${kind}
agents: [${kind}]
prompt: ${JSON.stringify(prompt)}
mcp_servers:
  - { name: remote, transport: streamable_http, url: "${http.url}" }
skills:
  - { name: tracecage-skill-proof-49, path: ./skill }
${plugin ? `plugins:\n  - { name: tracecage-plugin-proof-49, path: ./${plugin} }` : "plugins: []"}
`);
    config.workspace = workspace;
    const adapter = withFakeModel(kind, base, image, model.url);
    const options = {
      configDir: fixtureDir,
      authVolume: volume,
      sink: new FileTraceSink(temp),
      env: {
        ANTHROPIC_BASE_URL: model.url,
        ANTHROPIC_API_KEY: "test-key",
        OPENAI_API_KEY: "test-key",
        ENABLE_TOOL_SEARCH: "false",
      },
    };

    const bundled = await runAgent(config, adapter, options);
    expect(bundled.run.exitCode).toBe(0);
    expectPositiveEvidence(kind, requests.splice(0, requests.length));

    config.skills = [];
    config.plugins = [];
    const repeated = await runAgent(config, adapter, options);
    expect(repeated.run.exitCode).toBe(0);
    expectNoCarryover(kind, requests.splice(0, requests.length));

    expect(readFileSync(hostFile, "utf8")).toBe("host unchanged\n");
    await expectProfileSurvives(image, volume);
  } finally {
    model.stop();
    http.stop();
    await removeOwnedResources([
      ["volume", "rm", "-f", volume],
      ["image", "rm", image],
    ]);
    rmSync(temp, { recursive: true, force: true });
  }
}

describe.skipIf(!live)("real CLI skill and plugin discovery in Docker", () => {
  test("claude discovers and invokes the bundle, then cleans the same profile", async () => {
    await discoveryProof("claude");
  }, 600_000);

  test("codex discovers and invokes the bundle, then cleans the same profile", async () => {
    await discoveryProof("codex");
  }, 600_000);

  test("opencode discovers and invokes the shared skill, then cleans the same profile", async () => {
    await discoveryProof("opencode");
  }, 600_000);

  test("agy validates its native plugin format without credentials", async () => {
    const image = await uniqueImage(agyAdapter, "agy");
    try {
      const result = await runSandbox({
        runId: `agy-discovery-${shortId()}`,
        image,
        workspace: fixtureDir,
        command: ["agy", "plugin", "validate", "--strict", "/workspace/agy-plugin"],
        timeoutSeconds: 60,
      });
      expect(result.exitCode).toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toContain("Validation passed");
    } finally {
      await removeOwnedResources([["image", "rm", image]]);
    }
  }, 600_000);
});
