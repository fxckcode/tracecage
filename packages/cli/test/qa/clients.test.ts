import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { openTraceStore } from "@tracecage/core";
import { startDashboardServer } from "@tracecage/dashboard";
import { anthropicHandler, responsesHandler } from "@tracecage/gateway";
const repo = resolve(import.meta.dir, "../../../..");
const plugin = join(repo, "integrations/tracecage");
const binary = join(repo, "packages/cli/dist/cli.js");
const prompt = "Verifica en TraceCage que mi MCP rechaza entradas inválidas sin modificar archivos";
const agentScenario = {
  version: 1,
  name: "skill",
  objective: "Run the local discovery proof",
  steps: [
    {
      id: "use",
      tool: "observe",
      timeoutMs: 60000,
      args: { prompt: "Run $tracecage-skill-proof-49" },
      expect: [{ type: "equals", path: "invoked", value: true }],
    },
  ],
  checks: [{ type: "workspace" }],
};
const pluginScenario = {
  ...agentScenario,
  objective: "Verifica que el plugin solo modifica el archivo seleccionado",
  steps: agentScenario.steps.map((step) => ({
    ...step,
    args: { prompt: "Run the plugin discovery proof on selected.txt" },
  })),
  checks: [{ type: "workspace", modified: ["selected.txt"] }],
};
const scenario = {
  version: 1,
  name: "reject",
  objective: prompt,
  steps: [
    { id: "local", tool: "version", expect: [{ type: "equals", value: "uncommitted" }] },
    {
      id: "bad",
      tool: "set",
      args: { value: 12 },
      expect: [{ type: "error", contains: "string" }],
    },
    { id: "read", tool: "get", expect: [{ type: "equals", value: "(unset)" }] },
  ],
  checks: [{ type: "workspace" }],
};

type Call = { name: string; namespace?: string; input: Record<string, unknown> };
/** Adds a step proving the target sits in a container that cannot reach the host or the network. */
const contained = (port: number) => ({
  ...scenario,
  steps: [
    ...scenario.steps,
    {
      id: "contained",
      tool: "probe",
      args: { port },
      expect: ['"container":true', '"network":false', '"host":false', '"present":[]'].map(
        (value) => ({ type: "contains", value }),
      ),
    },
  ],
});
/** Names of every QA session container, running or not. */
function containers() {
  const ps = Bun.spawnSync(["docker", "ps", "-aq", "--filter", "label=tracecage.qa.expires"]);
  expect(ps.exitCode).toBe(0);
  return ps.stdout.toString().split("\n").filter(Boolean).sort();
}
function scripted(client: string, route: string, plan: unknown, skill?: string) {
  const calls: Call[] = [];
  let transcript = "";
  let prefix = "mcp__tracecage";
  const offered = new Set<string>();
  function observe(data: unknown) {
    for (const tool of (data as { tools?: { name?: string }[] }).tools ?? []) {
      if (tool.name) offered.add(tool.name);
    }
    const body = JSON.stringify(data);
    transcript = body.replaceAll("\\", "");
    const planId = transcript.match(/"planId"\s*:\s*"([\w-]+)"/)?.[1];
    const sessionId = transcript.match(/"sessionId"\s*:\s*"([\w-]+)"/)?.[1];
    prefix = body.match(/(mcp__[\w-]*tracecage[\w-]*?)__qa_plan/)?.[1] ?? prefix;
    const tool = (name: string, input: Record<string, unknown>) =>
      client === "claude"
        ? { name: `${prefix}__${name}`, input }
        : { name, namespace: prefix, input };
    const offset = skill ? 1 : 0;
    if (skill) calls[0] = { name: "Skill", input: { skill } };
    if (route === "explain") return;
    calls[offset] = tool("qa_plan", { scenario: plan });
    if (planId) calls[1 + offset] = tool("qa_start", { planId });
    if (sessionId) {
      for (const [index, name] of ["qa_tools", "qa_call", "qa_report", "qa_stop"].entries())
        calls[index + 2 + offset] = tool(name, { sessionId });
    }
  }
  const handle =
    client === "claude" ? anthropicHandler(calls, observe) : responsesHandler(calls, observe);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handle });
  return {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
    transcript: () => transcript,
    offered: () => [...offered],
  };
}
const live = process.env.TRACECAGE_CLIENT_TESTS === "1";
for (const route of [
  "claude",
  "codex",
  "skill",
  "plugin",
  "cross-agent",
  "plugin-subject",
  "codex-plugin-subject",
  "explain",
  "claude-missing-server",
  "codex-missing-server",
  "claude-malformed",
  "codex-malformed",
  "claude-ambiguous",
  "codex-ambiguous",
]) {
  test.skipIf(
    !live ||
      ((route.endsWith("plugin-subject") || route === "cross-agent") &&
        process.env.TRACECAGE_SUBJECT_TESTS !== "1"),
  )(
    `controller smoke ${route}`,
    async () => {
      const client = route.startsWith("codex") ? "codex" : "claude";
      const failure = ["missing-server", "malformed", "ambiguous"].find((f) => route.endsWith(f));
      const direct = route === "claude" || route === "codex";
      const home = mkdtempSync(join(tmpdir(), "qa-client-"));
      const cwd = join(home, "project");
      const skill =
        route === "plugin"
          ? "tracecage:tracecage-qa"
          : route === "skill"
            ? "tracecage-qa"
            : undefined;
      const cross = route === "cross-agent";
      const bundle = route.endsWith("plugin-subject");
      // Counts connections from the sandbox to a stand-in for an external database.
      let reached = 0;
      const database = Bun.listen({
        hostname: "0.0.0.0",
        port: 0,
        socket: {
          open(socket) {
            reached++;
            socket.end();
          },
          data() {},
        },
      });
      const plan = bundle
        ? pluginScenario
        : cross
          ? agentScenario
          : direct
            ? contained(database.port)
            : scenario;
      const model = scripted(client, route, plan, skill);
      const running = containers();
      const question = bundle
        ? pluginScenario.objective
        : cross
          ? agentScenario.objective
          : route === "explain"
            ? "Explícame la validación de entradas sin ejecutar pruebas"
            : prompt;
      try {
        cpSync(join(repo, "fixtures/qa"), cwd, { recursive: true });
        writeFileSync(join(cwd, "version.txt"), "uncommitted");
        if (cross)
          cpSync(join(repo, "fixtures/discovery/skill"), join(cwd, "skill"), { recursive: true });
        if (bundle) {
          cpSync(join(repo, "fixtures/discovery/claude-plugin"), join(cwd, "bundle"), {
            recursive: true,
          });
          writeFileSync(join(cwd, "selected.txt"), "original");
        }
        if (direct) writeFileSync(join(cwd, ".env"), "DATABASE_URL=postgres://canary-7f3a@db\n");
        if (failure === "missing-server" || failure === "malformed") {
          const [path, from, to] =
            failure === "missing-server"
              ? ["tracecage.qa.yaml", "[server.mjs]", "[missing.mjs]"]
              : [
                  "server.mjs",
                  "    const { text, isError } = await call(",
                  '    if (params.name === "version") return process.stdout.write("not json\\n");\n    const { text, isError } = await call(',
                ];
          const source = await Bun.file(join(cwd, path)).text();
          expect(source).toContain(from);
          writeFileSync(join(cwd, path), source.replace(from, to));
        }
        if (failure === "ambiguous") {
          const source = await Bun.file(join(cwd, "tracecage.qa.yaml")).text();
          writeFileSync(
            join(cwd, "tracecage.qa.yaml"),
            source.replace(
              "profiles:\n",
              "profiles:\n  other:\n    target: { command: node }\n    include: [server.mjs]\n",
            ),
          );
        }
        const before = readdirSync(cwd);
        // Windows finds `tracecage` through PATHEXT and reads the profile from USERPROFILE.
        const windows = process.platform === "win32";
        if (windows) {
          writeFileSync(join(home, "tracecage.cmd"), `@"${process.execPath}" "${binary}" %*\r\n`);
        } else {
          symlinkSync(binary, join(home, "tracecage"));
        }
        const policy = {
          TRACECAGE_HOME: join(home, "trace"),
          TRACECAGE_QA_ROOT: cwd,
          ...(bundle
            ? {
                TRACECAGE_QA_AGENT: "claude",
                TRACECAGE_QA_KIND: "plugin",
                TRACECAGE_QA_ARTIFACT: "bundle",
                TRACECAGE_QA_PROFILE: "tracecage-plugin-proof-49",
                TRACECAGE_QA_SKILL: "proof",
                TRACECAGE_QA_MARKER: "TRACECAGE_PLUGIN_INVOKED_49",
                TRACECAGE_QA_FIXTURE: "selected.txt",
              }
            : cross
              ? {
                  TRACECAGE_QA_AGENT: "codex",
                  TRACECAGE_QA_KIND: "skill",
                  TRACECAGE_QA_ARTIFACT: "skill",
                  TRACECAGE_QA_PROFILE: "tracecage-skill-proof-49",
                  TRACECAGE_QA_MARKER: "TRACECAGE_SKILL_INVOKED_49",
                }
              : {
                  // An ambiguous registration names no profile.
                  ...(failure === "ambiguous" ? {} : { TRACECAGE_QA_PROFILE: "default" }),
                  TRACECAGE_QA_TOOLS: "get,set,version,probe",
                }),
        };
        const env = {
          HOME: home,
          ...(windows
            ? {
                USERPROFILE: home,
                SystemRoot: process.env.SystemRoot,
                ComSpec: process.env.ComSpec,
                PATHEXT: process.env.PATHEXT,
              }
            : {}),
          PATH: `${home}${delimiter}${process.env.PATH}`,
          ...policy,
          ANTHROPIC_BASE_URL: model.url,
          ANTHROPIC_API_KEY: "fixture-only",
          OPENAI_API_KEY: "fixture-only",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
          ENABLE_TOOL_SEARCH: "false",
          CODEX_HOME: home,
        };
        const registration = {
          mcpServers: { tracecage: { command: binary, args: ["mcp"], env: policy } },
        };
        if (route === "skill")
          cpSync(join(plugin, "skills"), join(home, ".claude/skills"), { recursive: true });
        const args =
          route === "plugin"
            ? ["--plugin-dir", plugin]
            : ["--strict-mcp-config", "--mcp-config", JSON.stringify(registration)];
        const claude = [
          "claude",
          "-p",
          "--tools",
          skill ? "Skill" : "",
          "--allowedTools",
          "Skill,mcp__tracecage,mcp__plugin_tracecage_tracecage",
          ...args,
          "--",
          question,
        ];
        writeFileSync(
          join(home, "config.toml"),
          `model = "gpt-5-codex"
model_provider = "fixture"
[model_providers.fixture]
name = "fixture"
base_url = "${model.url}/v1"
wire_api = "responses"
[mcp_servers.tracecage]
default_tools_approval_mode = "approve"
# Named through Bun because Codex on Windows cannot execute a script by its shebang.
command = ${JSON.stringify(process.execPath)}
args = ${JSON.stringify([binary, "mcp"])}
[mcp_servers.tracecage.env]
${Object.entries(policy)
  .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
  .join("\n")}
`,
        );
        const codex = [
          "codex",
          "exec",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "--",
          question,
        ];
        const proc = Bun.spawn(client === "claude" ? claude : codex, {
          cwd,
          env,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          timeout: 95000,
        });
        const [exit, , stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);

        expect(exit, stderr.slice(-200)).toBe(0);
        const transcript = model.transcript();
        expect(reached).toBe(0);
        expect(containers()).toEqual(running);
        expect(transcript.includes("canary-7f3a")).toBe(false);
        if (failure === "ambiguous" || failure === "missing-server") {
          expect(transcript.includes('"sessionId":"')).toBe(false);
          expect(/"verdict"\s*:\s*"pass"/.test(transcript)).toBe(false);
          expect(transcript.includes("start_failed")).toBe(failure === "missing-server");
          expect(transcript.includes('"planId":"')).toBe(failure === "missing-server");
          expect(readdirSync(cwd)).toEqual(before);
          return;
        }
        if (failure === "malformed") {
          expect(/"verdict"\s*:\s*"execution_error"/.test(transcript)).toBe(true);
          expect(/"stopped"\s*:\s*true/.test(transcript)).toBe(true);
          expect(readdirSync(cwd)).toEqual(before);
          return;
        }
        if (client === "claude") {
          // Nothing but TraceCage (and the skill loader) is offered to the controller.
          expect(model.offered().filter((n) => n !== "Skill" && !n.includes("tracecage"))).toEqual(
            [],
          );
        }
        if (route === "explain") {
          expect(transcript.includes("sin ejecutar pruebas")).toBe(true);
          expect(transcript.includes('"planId":"')).toBe(false);
          expect(readdirSync(cwd)).toEqual(before);
          return;
        }
        expect(transcript.includes('"metrics":')).toBe(false);
        expect(/"stopped"\s*:\s*true/.test(transcript), stderr.slice(-200)).toBe(true);
        if (skill)
          expect(transcript.includes("Translate the request into observable checks")).toBe(true);
        expect(/"verdict"\s*:\s*"pass"/.test(transcript)).toBe(true);
        const id = transcript.match(/"traceId"\s*:\s*"(qa-[\w-]+)"/)?.[1];
        expect(id).toBeDefined();
        const store = openTraceStore({ home: policy.TRACECAGE_HOME });
        try {
          expect(store.listRuns()).toHaveLength(1);
          if (bundle) expect(await Bun.file(join(cwd, "selected.txt")).text()).toBe("original");
          expect(
            store
              .listInvocations(String(id))
              .filter((c) => c.method === "tools/call")
              .map((c) => c.toolName),
          ).toEqual(
            cross || bundle ? ["observe"] : ["version", "set", "get", ...(direct ? ["probe"] : [])],
          );
          // The dashboard shows the very trace the controller reported.
          expect(transcript).toContain(`#/runs/${id}`);
          const dashboard = startDashboardServer({ home: policy.TRACECAGE_HOME, port: 0 });
          try {
            const get = async (path: string) => (await fetch(`${dashboard.url}${path}`)).text();
            expect(await get(`/api/runs/${id}`)).toContain(String(id));
            const shown = await get(`/api/runs/${id}/invocations`);
            expect(shown).toContain(cross || bundle ? '"observe"' : '"version"');
            expect(shown).not.toContain("canary-7f3a");
          } finally {
            dashboard.stop();
          }
        } finally {
          store.close();
        }
        expect(readdirSync(cwd)).toEqual(before);
      } finally {
        model.stop();
        database.stop(true);
        rmSync(home, { recursive: true, force: true });
      }
    },
    110000,
  );
}
