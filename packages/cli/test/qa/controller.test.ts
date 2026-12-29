import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openTraceStore } from "@tracecage/core";
import { Controller, scope } from "../../src/qa/controller.js";

const cli = resolve(import.meta.dir, "../../src/bin.ts");
const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function project() {
  const dir = mkdtempSync(join(tmpdir(), "tc-controller-"));
  temps.push(dir);
  const root = join(dir, "project");
  cpSync(resolve(import.meta.dir, "../../../../fixtures/qa"), root, { recursive: true });
  writeFileSync(join(root, "version.txt"), "local edit");
  return {
    TRACECAGE_HOME: join(dir, "home"),
    TRACECAGE_QA_ROOT: root,
    TRACECAGE_QA_PROFILE: "default",
    TRACECAGE_QA_TOOLS: "get,set,version,sleep",
  };
}
const scenario = {
  version: 1,
  name: "validation",
  objective: "reject invalid input without writing files",
  steps: [
    { id: "current", tool: "version", expect: [{ type: "equals", value: "local edit" }] },
    {
      id: "bad",
      tool: "set",
      args: { value: 12 },
      expect: [{ type: "error", contains: "string" }],
    },
    { id: "clean", tool: "get", expect: [{ type: "equals", value: "(unset)" }] },
  ],
  checks: [{ type: "workspace" }],
};
test("closed scope, single-use plan, independent connections and bounded requests", async () => {
  const env = project();
  const a = new Controller(scope(env));
  const b = new Controller(scope(env));
  const { planId } = await a.invoke("qa_plan", { scenario });
  await expect(b.invoke("qa_start", { planId })).rejects.toThrow("invalid_plan");
  await expect(a.invoke("qa_plan", { scenario, network: "open" })).rejects.toThrow(
    "invalid_request",
  );
  await expect(
    a.invoke("qa_plan", { scenario: { ...scenario, benchmark: { step: "clean", samples: 51 } } }),
  ).rejects.toThrow("budget_exceeded");
  await expect(
    a.invoke("qa_plan", {
      scenario: { ...scenario, steps: [{ ...scenario.steps[0], tool: "probe" }] },
    }),
  ).rejects.toThrow("tool_denied");
  writeFileSync(join(env.TRACECAGE_QA_ROOT, "version.txt"), "changed");
  await expect(a.invoke("qa_start", { planId })).rejects.toThrow("plan_changed");
  await expect(a.invoke("qa_start", { planId })).rejects.toThrow("invalid_plan");
});
for (const [change, from, to] of [
  ["more included files", "version.txt]", "version.txt, extra.txt]"],
  ["another command", "command: node", "command: sh"],
  ["a larger budget", "max_calls: 50", "max_calls: 1000"],
] as const) {
  test(`a profile edited after server start is rejected: ${change}`, async () => {
    const env = project();
    writeFileSync(join(env.TRACECAGE_QA_ROOT, "extra.txt"), "private");
    const controller = new Controller(scope(env));
    const { planId } = await controller.invoke("qa_plan", { scenario });
    const file = join(env.TRACECAGE_QA_ROOT, "tracecage.qa.yaml");
    const original = readFileSync(file, "utf8");
    expect(original).toContain(from);
    writeFileSync(file, original.replace(from, to));
    await expect(controller.invoke("qa_start", { planId })).rejects.toThrow("restart_required");
    await expect(controller.invoke("qa_plan", { scenario })).rejects.toThrow("restart_required");
    // Restoring the approved profile needs no restart; a new server approves the new one.
    writeFileSync(file, original);
    expect(await controller.invoke("qa_plan", { scenario })).toMatchObject({ calls: 3 });
  });
}
test("the preview names the steps that send unvalidated input", async () => {
  const controller = new Controller(scope(project()));
  expect(await controller.invoke("qa_plan", { scenario })).toMatchObject({
    unvalidatedSteps: ["bad"],
  });
});
test("the preview counts stable_schema repeats toward max_calls", async () => {
  const controller = new Controller(scope(project()));
  const repeated = {
    ...scenario,
    steps: [
      { id: "s1", tool: "get", expect: [{ type: "stable_schema", repeats: 2 }] },
      {
        id: "s2",
        tool: "version",
        expect: [
          { type: "stable_schema", repeats: 3 },
          { type: "stable_schema", repeats: 1 },
        ],
      },
    ],
  };
  expect(await controller.invoke("qa_plan", { scenario: repeated })).toMatchObject({ calls: 7 });
  const overBudget = {
    ...scenario,
    steps: Array.from({ length: 6 }, (_, i) => ({
      id: `s${i}`,
      tool: "get",
      expect: [{ type: "stable_schema", repeats: 8 }],
    })),
  };
  await expect(controller.invoke("qa_plan", { scenario: overBudget })).rejects.toThrow(
    "budget_exceeded",
  );
});
async function connect(env: ReturnType<typeof project>) {
  const client = new Client({ name: "controller", version: "1" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    expect(JSON.parse((result.content as { text: string }[])[0]?.text ?? "")).toEqual(
      result.structuredContent,
    );
    return result.structuredContent as Record<string, unknown>;
  };
  return { client, call };
}
test("SDK discovers tools and can validate without Docker", async () => {
  const { client, call } = await connect(project());
  try {
    expect((await client.listTools()).tools).toHaveLength(7);
    expect(await call("qa_plan", { scenario })).toMatchObject({ ok: true, network: "none" });
    expect(await call("qa_plan", { root: "/" })).toEqual({ ok: false, code: "invalid_request" });
  } finally {
    await client.close();
  }
}, 15000);
const live = process.env.TRACECAGE_DOCKER_TESTS === "1";
test.skipIf(!live)(
  "SDK checks the local edit, rejection and workspace against the dashboard trace",
  async () => {
    const env = project();
    const server = join(env.TRACECAGE_QA_ROOT, "server.mjs");
    writeFileSync(
      server,
      readFileSync(server, "utf8").replace(
        "inputSchema: { type:",
        'inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type:',
      ),
    );
    const { client, call } = await connect(env);
    try {
      const { planId } = await call("qa_plan", { scenario });
      const { sessionId, traceId } = await call("qa_start", { planId });
      expect(await call("qa_tools", { sessionId })).toMatchObject({ ok: true });
      expect(await call("qa_call", { sessionId })).toMatchObject({ verdict: "pass" });
      expect(await call("qa_call", { sessionId })).toMatchObject({ code: "not_callable" });
      expect(await call("qa_report", { sessionId })).toMatchObject({
        report: { traceId, verdict: "pass" },
      });
      for (let i = 0; i < 2; i++)
        expect(await call("qa_stop", { sessionId })).toMatchObject({ stopped: true });
      const store = openTraceStore({ home: env.TRACECAGE_HOME });
      try {
        const calls = store
          .listInvocations(String(traceId))
          .filter((c) => c.method === "tools/call");
        expect(calls.map((c) => c.toolName)).toEqual(["version", "set", "get"]);
        expect(calls[1]?.errorClass).toBe("tool");
      } finally {
        store.close();
      }
      expect(readFileSync(join(env.TRACECAGE_QA_ROOT, "version.txt"), "utf8")).toBe("local edit");
    } finally {
      await client.close();
    }
  },
  60000,
);

const discovery = resolve(import.meta.dir, "../../../../fixtures/discovery");
function subject(agent: string, plugin: boolean) {
  return {
    ...project(),
    TRACECAGE_QA_ROOT: discovery,
    TRACECAGE_QA_AGENT: agent,
    TRACECAGE_QA_PROFILE: plugin ? "tracecage-plugin-proof-49" : "tracecage-skill-proof-49",
    TRACECAGE_QA_ARTIFACT: plugin ? "claude-plugin" : "skill",
    TRACECAGE_QA_KIND: plugin ? "plugin" : "skill",
    TRACECAGE_QA_SKILL: "proof",
    TRACECAGE_QA_MARKER: plugin ? "TRACECAGE_PLUGIN_INVOKED_49" : "TRACECAGE_SKILL_INVOKED_49",
  };
}
test("agent policy rejects unsupported bundles and missing invocation markers before launch", async () => {
  expect(() => scope(subject("codex", true))).toThrow("unsupported_plugin");
  const env = subject("claude", false);
  env.TRACECAGE_QA_MARKER = "missing_marker";
  await expect(new Controller(scope(env)).invoke("qa_plan", {})).rejects.toThrow(
    "invalid_skill_or_marker",
  );
});
test("a skill or plugin subject refuses to act as an identity", async () => {
  const plan = new Controller(scope(subject("claude", false))).invoke("qa_plan", {
    scenario: {
      version: 1,
      name: "identity",
      objective: "never applied silently",
      checks: [{ type: "tools", as: "guest", present: ["observe"] }],
    },
  });
  await expect(plan).rejects.toThrow("invalid_request");
});
for (const [agent, plugin] of [
  ["claude", false],
  ["claude", true],
  ["codex", false],
] as const) {
  test.skipIf(process.env.TRACECAGE_SUBJECT_TESTS !== "1")(
    `offline ${agent} ${plugin ? "plugin" : "skill"} and clean control`,
    async () => {
      const env = subject(agent, plugin);
      const { client, call } = await connect(env);
      try {
        for (const withoutArtifact of [false, true]) {
          const prompt =
            agent === "codex" ? "Run $tracecage-skill-proof-49" : "Run the discovery proof";
          const request = {
            withoutArtifact,
            scenario: {
              version: 1,
              name: "proof",
              objective: prompt,
              checks: [{ type: "workspace" }],
              steps: [
                {
                  id: "use",
                  tool: "observe",
                  args: { prompt },
                  timeoutMs: 60000,
                  expect: [{ type: "equals", path: "invoked", value: !withoutArtifact }],
                },
              ],
            },
          };
          const { planId } = await call("qa_plan", request);
          const { sessionId } = await call("qa_start", { planId });
          try {
            expect(await call("qa_call", { sessionId })).toMatchObject({ verdict: "pass" });
            expect(await call("qa_report", { sessionId })).toMatchObject({
              report: {
                checks: expect.arrayContaining([
                  expect.objectContaining({
                    type: "agent",
                    actual: expect.objectContaining({
                      discovered: !withoutArtifact,
                      invoked: !withoutArtifact,
                    }),
                  }),
                ]),
              },
            });
          } finally {
            expect(await call("qa_stop", { sessionId })).toMatchObject({ stopped: true });
          }
        }
      } finally {
        await client.close();
      }
    },
    180000,
  );
}

function json(env: ReturnType<typeof project>, request: unknown, validate = false) {
  const processResult = Bun.spawnSync(
    [process.execPath, cli, "qa-json", ...(validate ? ["--validate"] : [])],
    {
      env: { ...env, PATH: process.env.PATH, HOME: process.env.HOME },
      stdin: Buffer.from(JSON.stringify(request)),
      timeout: 30000,
    },
  );
  return JSON.parse(processResult.stdout.toString());
}
test("JSON and SDK enforce the same scope before any launch", async () => {
  const env = project();
  const { client, call } = await connect(env);
  try {
    for (const request of [
      { scenario, database: "postgres://external.invalid/db" },
      { scenario, approved: true },
    ]) {
      const result = json(env, request);
      expect(result).toEqual({ ok: false, code: "invalid_request" });
      expect(await call("qa_plan", request)).toEqual(result);
    }
    expect(json(env, { scenario }, true)).toMatchObject({ ok: true, calls: 3, network: "none" });
  } finally {
    await client.close();
  }
}, 15000);
test.skipIf(!live)(
  "a step that expects success keeps validating its arguments",
  async () => {
    const env = project();
    const request = {
      scenario: {
        ...scenario,
        steps: [{ id: "typed", tool: "set", args: { value: 12 }, expect: [{ type: "success" }] }],
      },
    };
    expect(json(env, request)).toEqual({ ok: false, code: "invalid_args" });
  },
  60000,
);
test.skipIf(!live)(
  "JSON shares writes within a plan, starts fresh and leaves no host state",
  () => {
    const env = project();
    const write = {
      ...scenario,
      steps: [
        { id: "write", tool: "set", args: { value: "fixture" }, expect: [{ type: "success" }] },
        { id: "read", tool: "get", expect: [{ type: "equals", value: "fixture" }] },
      ],
      checks: [{ type: "workspace", added: ["state.txt"] }],
    };
    const first = json(env, { scenario: write });
    const second = json(env, { scenario });
    expect(first.report.verdict).toBe("pass");
    expect(second.report.verdict).toBe("pass");
    expect(second.report.traceId).not.toBe(first.report.traceId);
    expect(second.report.metrics).toBeUndefined();
    expect(existsSync(join(env.TRACECAGE_QA_ROOT, "state.txt"))).toBe(false);
  },
  75000,
);
test.skipIf(!live)(
  "stop interrupts an active call and removes the container",
  async () => {
    const env = project();
    const { client, call } = await connect(env);
    try {
      const { planId } = await call("qa_plan", {
        scenario: {
          ...scenario,
          steps: [
            { id: "pause", tool: "sleep", args: { ms: 9000 }, expect: [{ type: "success" }] },
          ],
        },
      });
      const { sessionId, traceId } = await call("qa_start", { planId });
      const pending = call("qa_call", { sessionId });
      await Bun.sleep(300);
      expect(await call("qa_status", { sessionId })).toMatchObject({ state: "running" });
      expect(await call("qa_stop", { sessionId })).toMatchObject({ stopped: true });
      expect(await pending).toMatchObject({ ok: false });
      const ps = Bun.spawnSync(["docker", "ps", "-aq", "--filter", `name=tracecage-${traceId}`]);
      expect(ps.exitCode).toBe(0);
      expect(ps.stdout.toString().trim()).toBe("");
    } finally {
      await client.close();
    }
  },
  30000,
);

test("SDK and JSON report an unavailable Docker daemon without exposing its address", async () => {
  const env = {
    ...project(),
    DOCKER_HOST: `unix://${tmpdir()}/offline-${crypto.randomUUID()}.sock`,
  };
  const { client, call } = await connect(env);
  try {
    const { planId } = await call("qa_plan", { scenario });
    const error = { ok: false, code: "docker_unavailable" };
    expect(await call("qa_start", { planId })).toEqual(error);
    expect(json(env, { scenario })).toEqual(error);
  } finally {
    await client.close();
  }
}, 15000);

test.skipIf(!live)(
  "expired sessions cannot be reused",
  async () => {
    const env = project();
    const path = join(env.TRACECAGE_QA_ROOT, "tracecage.qa.yaml");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace("lifetime_seconds: 120", "lifetime_seconds: 12"),
    );
    const { client, call } = await connect(env);
    try {
      const { planId } = await call("qa_plan", { scenario });
      const { sessionId, expires } = await call("qa_start", { planId });
      expect(typeof expires).toBe("number");
      await Bun.sleep(Number(expires) - Date.now() + 200);
      expect(await call("qa_call", { sessionId })).toEqual({ ok: false, code: "expired" });
      expect(await call("qa_stop", { sessionId })).toMatchObject({ stopped: true });
    } finally {
      await client.close();
    }
  },
  30000,
);
test.skipIf(!live)(
  "qa-json exits 1 when the scenario fails",
  () => {
    const env = project();
    const failing = {
      ...scenario,
      steps: [{ id: "read", tool: "get", expect: [{ type: "equals", value: "never written" }] }],
    };
    const result = Bun.spawnSync([process.execPath, cli, "qa-json"], {
      env: { ...env, PATH: process.env.PATH, HOME: process.env.HOME },
      stdin: Buffer.from(JSON.stringify({ scenario: failing })),
      timeout: 60000,
    });
    expect(JSON.parse(result.stdout.toString()).report.verdict).toBe("fail");
    expect(result.exitCode).toBe(1);
  },
  90000,
);
test("qa-json takes its scope as flags", () => {
  const env = project();
  const { TRACECAGE_QA_ROOT, TRACECAGE_QA_PROFILE, TRACECAGE_QA_TOOLS, ...rest } = env;
  const flags = [
    ["--root", TRACECAGE_QA_ROOT],
    ["--profile", TRACECAGE_QA_PROFILE],
    ["--tools", TRACECAGE_QA_TOOLS],
  ].flat() as string[];
  const result = Bun.spawnSync([process.execPath, cli, "qa-json", "--validate", ...flags], {
    env: { ...rest, PATH: process.env.PATH, HOME: process.env.HOME },
    stdin: Buffer.from(JSON.stringify({ scenario })),
    timeout: 30000,
  });
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ ok: true, calls: 3 });
}, 30000);
