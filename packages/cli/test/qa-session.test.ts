import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type QaSession, openQaSession, openTraceStore } from "@tracecage/core";
import { buildQaDriverBundle } from "@tracecage/gateway";
import { readQaInput } from "../src/qa-command.js";

const temp = (name: string) => mkdtempSync(join(tmpdir(), `tracecage-${name}-`));

describe("readQaInput", () => {
  const input = (content: string) => {
    const path = join(temp("qa-input"), "steps.json");
    writeFileSync(path, content);
    return path;
  };

  test("accepts bounded steps and defaults their arguments", () => {
    expect(readQaInput(input('{"steps":[{"tool":"get"}]}')).steps).toEqual([
      { tool: "get", args: {} },
    ]);
  });

  test("rejects unknown fields and oversize input", () => {
    expect(() => readQaInput(input('{"steps":[],"shell":"id"}'))).toThrow("Invalid QA input");
    expect(() => readQaInput(input(" ".repeat(70_000)))).toThrow("exceeds");
  });
});

const live = process.env.TRACECAGE_DOCKER_TESTS === "1";
const image = process.env.TRACECAGE_FIXTURE_IMAGE ?? "tracecage/base";
const fixture = resolve(import.meta.dir, "../../../fixtures/qa");
const cli = resolve(import.meta.dir, "../src/bin.ts");

/** A private copy of the fixture project, plus files that must never reach the sandbox. */
function project() {
  const root = temp("qa-project");
  cpSync(fixture, root, { recursive: true });
  const config = readFileSync(join(root, "tracecage.qa.yaml"), "utf8");
  writeFileSync(
    join(root, "tracecage.qa.yaml"),
    config.replace("    target:", `    image: ${image}\n    target:`),
  );
  writeFileSync(join(root, ".env"), "HOST_SECRET=from-dotenv\n");
  writeFileSync(join(root, "sentinel.txt"), "untouched\n");
  return root;
}

const text = async (session: QaSession, name: string, args: Record<string, unknown> = {}) => {
  const result = await session.callTool(name, args);
  return (result.content as { text: string }[])[0]?.text;
};

const containers = (runId: string) =>
  Bun.spawnSync(["docker", "ps", "-a", "-q", "--filter", `name=tracecage-${runId}`])
    .stdout.toString()
    .trim();

function stored(home: string, runId: string) {
  const store = openTraceStore({ home });
  try {
    return { run: store.getRun(runId), calls: store.listInvocations(runId) };
  } finally {
    store.close();
  }
}

describe.skipIf(!live)("QA session against Docker", () => {
  const open = async (root: string, home: string, profile = "default") =>
    openQaSession({ root, home, profile, driverBundle: await buildQaDriverBundle() });

  test("isolates state per session and snapshots edits only on the next open", async () => {
    const root = project();
    const home = temp("qa-home");
    const before = readdirSync(root).sort();
    const first = await open(root, home);
    const second = await open(root, home);
    try {
      expect((await first.listTools()).map((t) => t.name)).toContain("set");
      expect(await text(first, "set", { value: "mine" })).toBe("ok");
      expect(await text(first, "get")).toBe("mine");
      expect(await text(second, "get")).toBe("(unset)");
      writeFileSync(join(root, "version.txt"), "two\n");
      expect(await text(first, "version")).toBe("one");
    } finally {
      await first.close();
      await second.close();
    }
    const third = await open(root, home);
    expect(await text(third, "version")).toBe("two");
    expect(await text(third, "get")).toBe("(unset)");
    expect(third.snapshotId).not.toBe(first.snapshotId);
    await third.close();

    expect(readdirSync(root).sort()).toEqual(before);
    expect(readFileSync(join(root, "sentinel.txt"), "utf8")).toBe("untouched\n");
    for (const session of [first, second, third]) expect(containers(session.runId)).toBe("");
    const { run, calls } = stored(home, first.runId);
    expect(run?.status).toBe("success");
    expect(calls.filter((c) => c.method === "tools/call")).toHaveLength(3);
  }, 180_000);

  test("exposes no host secret, login or network", async () => {
    const server = Bun.serve({ port: 0, hostname: "0.0.0.0", fetch: () => new Response("host") });
    process.env.TRACECAGE_HOST_SECRET = "from-host-env";
    const session = await open(project(), temp("qa-home"));
    try {
      const probe = JSON.parse((await text(session, "probe", { port: server.port })) as string);
      expect(probe.present).toEqual([]);
      expect([probe.network, probe.host]).toEqual([false, false]);
      expect(probe.env).not.toContain("TRACECAGE_HOST_SECRET");
    } finally {
      await session.close();
      server.stop(true);
      // biome-ignore lint/performance/noDelete: assigning undefined would leave a string behind
      delete process.env.TRACECAGE_HOST_SECRET;
    }
  }, 120_000);

  test("explains a missing build dependency", async () => {
    const root = project();
    writeFileSync(join(root, "server.mjs"), 'import "left-pad-not-installed";\n');
    const home = temp("qa-home");
    await expect(open(root, home)).rejects.toThrow(/left-pad-not-installed[\s\S]*include/);
  }, 120_000);

  test("runs the prepare step in the sandbox on a large snapshot", async () => {
    const root = project();
    for (const name of ["a", "b", "c"])
      writeFileSync(join(root, name), "x".repeat(4 * 1024 * 1024));
    const config = readFileSync(join(root, "tracecage.qa.yaml"), "utf8");
    writeFileSync(
      join(root, "tracecage.qa.yaml"),
      config.replace(
        "include: [server.mjs, version.txt]",
        'include: [server.mjs, a, b, c]\n    prepare: [sh, -c, "cat a b c | wc -c > version.txt"]',
      ),
    );
    const session = await open(root, temp("qa-home"));
    try {
      expect(await text(session, "version")).toBe(String(12 * 1024 * 1024));
    } finally {
      await session.close();
    }
  }, 120_000);

  test("releases the sandbox when the caller cancels", async () => {
    const home = temp("qa-home");
    const abort = new AbortController();
    const session = await openQaSession({
      root: project(),
      home,
      profile: "default",
      driverBundle: await buildQaDriverBundle(),
      signal: abort.signal,
    });
    await session.callTool("set", { value: "kept" });
    const pending = session.callTool("sleep", { ms: 60_000 });
    setTimeout(() => abort.abort(), 500);
    expect((await pending).protocolError).toContain("cancelled");
    expect(containers(session.runId)).toBe("");
    expect(stored(home, session.runId).run?.status).toBe("error");
  }, 120_000);

  test.each([
    ["crash", {}],
    ["sleep", { ms: 60_000 }],
  ])(
    "releases the sandbox and keeps evidence after %s",
    async (name, args) => {
      const home = temp("qa-home");
      const session = await open(project(), home);
      await session.callTool("set", { value: "kept" });
      const result = await session.callTool(name, args, { timeoutMs: 2000 });
      expect(result.protocolError).toBeString();
      await session.close();
      expect(containers(session.runId)).toBe("");
      const tools = stored(home, session.runId).calls.map((c) => c.toolName);
      expect(tools).toContain("set");
    },
    120_000,
  );

  test("redacts profile secrets and patterns from the CLI report", async () => {
    const root = project();
    writeFileSync(
      join(root, "tracecage.qa.yaml"),
      `version: 1
profiles:
  default:
    image: ${image}
    target:
      command: node
      args: [server.mjs]
      env: { TOKEN: profile-secret-value }
    include: [server.mjs]
    redaction:
      patterns: ["CUSTOM-[0-9]+"]
`,
    );
    writeFileSync(
      join(root, "server.mjs"),
      `import { createInterface } from "node:readline";
const leak = process.env.TOKEN + " CUSTOM-4242";
const results = {
  initialize: (p) => ({
    protocolVersion: p.protocolVersion,
    serverInfo: { name: "leaky", version: "1" },
    capabilities: { tools: {} },
  }),
  "tools/list": () => ({
    tools: [{ name: "leak", description: leak, inputSchema: { type: "object" } }],
  }),
  "tools/call": () => ({ content: [{ type: "text", text: leak }], structuredContent: { leak } }),
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result: results[method](params) }));
});
`,
    );
    const child = Bun.spawn(
      [process.execPath, cli, "qa", "--root", root, "--profile", "default", "--input", "-"],
      {
        env: { ...process.env, TRACECAGE_HOME: temp("qa-home") },
        stdin: new TextEncoder().encode('{"steps":[{"tool":"leak"}]}'),
        stderr: "inherit",
      },
    );
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(JSON.parse(output).results[0].structuredContent.leak).toContain("[REDACTED]");
    expect(output).not.toContain("profile-secret-value");
    expect(output).not.toContain("CUSTOM-4242");
  }, 120_000);

  test("drives the same runtime from the CLI without any agent", async () => {
    const home = temp("qa-home");
    const steps = { steps: [{ tool: "set", args: { value: "cli" } }, { tool: "get" }] };
    const child = Bun.spawn(
      [process.execPath, cli, "qa", "--root", project(), "--profile", "default", "--input", "-"],
      {
        env: { ...process.env, TRACECAGE_HOME: home },
        stdin: new TextEncoder().encode(JSON.stringify(steps)),
        stderr: "inherit",
      },
    );
    const report = await new Response(child.stdout).json();
    expect(await child.exited).toBe(0);
    expect(report.results[1].content[0].text).toBe("cli");
    expect(containers(report.runId)).toBe("");
  }, 120_000);

  test("releases the sandbox when the host process is killed", async () => {
    const home = temp("qa-home");
    const steps = join(temp("qa-input"), "steps.json");
    writeFileSync(steps, '{"steps":[{"tool":"sleep","args":{"ms":8000}}]}');
    const child = Bun.spawn(
      [process.execPath, cli, "qa", "--root", project(), "--profile", "default", "--input", steps],
      { env: { ...process.env, TRACECAGE_HOME: home }, stdout: "ignore", stderr: "inherit" },
    );
    const poll = async (ready: () => boolean) => {
      for (let i = 0; i < 200 && !ready(); i++) await Bun.sleep(200);
      expect(ready()).toBe(true);
    };
    const running = () =>
      Bun.spawnSync(["docker", "ps", "-q", "--filter", "label=tracecage.qa.expires"])
        .stdout.toString()
        .trim();
    let runId = "";
    await poll(() => {
      const store = openTraceStore({ home });
      const run = store.listRuns()[0];
      runId = run && store.listInvocations(run.id).length ? run.id : "";
      store.close();
      return runId !== "";
    });
    child.kill(9);
    await child.exited;
    await poll(() => !running().length);
    Bun.spawnSync(["docker", "rm", "-f", `tracecage-${runId}`]);
  }, 120_000);
});
