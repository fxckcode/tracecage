import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    { id: "bad", tool: "set", args: { value: 1 }, expect: [{ type: "error", contains: "string" }] },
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
