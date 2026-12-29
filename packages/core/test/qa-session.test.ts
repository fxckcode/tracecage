import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Attach,
  type Docker,
  type DriverMessage,
  type DriverRequest,
  openQaSession,
  openTraceStore,
} from "../src/index.js";

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "tracecage-qa-"));
  writeFileSync(
    join(root, "tracecage.qa.yaml"),
    `version: 1
profiles:
  default:
    target: { command: node, args: [server.mjs] }
    include: [server.mjs]
    limits: { max_calls: 2 }
`,
  );
  writeFileSync(join(root, "server.mjs"), "// never run on the host\n");
  const home = mkdtempSync(join(tmpdir(), "tracecage-home-"));
  const driverBundle = join(home, "driver.mjs");
  writeFileSync(driverBundle, "driver");
  return { root, home, driverBundle };
}

type Reply = (request: DriverRequest, send: (message: DriverMessage) => void) => void;

/** A stand-in for the container: answers protocol lines without running anything. */
function fakeSandbox(reply: Reply = () => {}) {
  const commands: string[] = [];
  const docker: Docker = async (args) => {
    commands.push(args.join(" "));
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  let exit = (_code: number) => {};
  const attach: Attach = () => {
    const queue: Uint8Array[] = [];
    let wake = () => {};
    let done = false;
    const stop = () => {
      done = true;
      wake();
      exit(0);
    };
    const send = (message: DriverMessage) => {
      queue.push(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
      wake();
    };
    return {
      write(data) {
        const line = data.startsWith("driver") ? data.slice("driver".length) : data;
        if (!line) return;
        const request = JSON.parse(line) as DriverRequest;
        if (request.op === "init") send({ id: request.id, ok: true });
        else reply(request, send);
      },
      end: stop,
      stdout: (async function* () {
        while (!done || queue.length) {
          const next = queue.shift();
          if (next) yield next;
          else
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
        }
      })(),
      stderr: (async function* () {})(),
      exited: new Promise((resolve) => {
        exit = resolve;
      }),
      kill: stop,
    };
  };
  return { docker, attach, commands };
}

const echo: Reply = (request, send) => {
  if (request.op !== "call") return;
  send({
    event: {
      serverName: "target",
      transport: "stdio",
      method: "tools/call",
      toolName: request.name,
      args: { api_key: "sk-abcdefghijklmnopqrstuvwx" },
      latencyMs: 1,
      status: "ok",
      errorClass: null,
      createdAt: new Date().toISOString(),
    },
  });
  send({ id: request.id, ok: true, result: { content: [{ type: "text", text: "hi" }] } });
};

function stored(home: string, runId: string) {
  const store = openTraceStore({ home });
  try {
    return { run: store.getRun(runId), calls: store.listInvocations(runId) };
  } finally {
    store.close();
  }
}

describe("openQaSession", () => {
  test("isolates the container and records a redacted run", async () => {
    const env = workspace();
    const sandbox = fakeSandbox(echo);
    const session = await openQaSession({ ...env, profile: "default", ...sandbox });
    const result = await session.callTool("echo", {});
    expect(result).toMatchObject({ isError: false, content: [{ type: "text", text: "hi" }] });
    await session.close();
    await session.close();

    const create = sandbox.commands.find((c) => c.startsWith("create")) as string;
    for (const flag of ["--network none", "--read-only", "--cap-drop ALL", "--pull never"]) {
      expect(create).toContain(flag);
    }
    expect(create).not.toMatch(/ (-v|--mount|-e|-p|--publish) /);
    expect(sandbox.commands.at(-1)).toBe(`rm -f -v tracecage-${session.runId}`);

    const { run, calls } = stored(env.home, session.runId);
    expect(run?.status).toBe("success");
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0]?.args)).not.toContain("sk-abc");
  });

  test("sends outsideDirs on init, exposes env, and queries outside writes", async () => {
    const env = workspace();
    writeFileSync(
      join(env.root, "tracecage.qa.yaml"),
      `version: 1
profiles:
  default:
    target: { command: node, args: [server.mjs], env: { API_KEY: target-secret } }
    identities:
      admin: { env: { API_KEY: admin-secret, ROLE: admin } }
    include: [server.mjs]
`,
    );
    const seen: DriverRequest[] = [];
    const sandbox = fakeSandbox((request, send) => {
      seen.push(request);
      if (request.op === "outside") {
        send({
          id: request.id,
          ok: true,
          result: { added: ["/tmp/drop.txt"], modified: [], deleted: [] },
        });
      }
    });
    let initReq: Extract<DriverRequest, { op: "init" }> | undefined;
    const attach: Attach = (container) => {
      const inner = sandbox.attach(container);
      return {
        ...inner,
        write(data) {
          const line = data.startsWith("driver") ? data.slice("driver".length) : data;
          if (line) {
            const parsed = JSON.parse(line) as DriverRequest;
            if (parsed.op === "init") initReq = parsed;
          }
          inner.write(data);
        },
      };
    };
    const session = await openQaSession({
      ...env,
      profile: "default",
      docker: sandbox.docker,
      attach,
    });
    expect(initReq?.outsideDirs).toEqual(["/tmp", "/home/node", "/dev/shm", "/dev/mqueue"]);
    expect(session.env).toEqual({
      API_KEY: ["target-secret", "admin-secret"],
      ROLE: ["admin"],
    });
    expect(await session.outsideWrites()).toEqual({
      added: ["/tmp/drop.txt"],
      modified: [],
      deleted: [],
    });
    expect(seen.some((r) => r.op === "outside")).toBe(true);
    await session.close();
  });

  test("stores long target stderr as redacted text", async () => {
    const env = workspace();
    const sandbox = fakeSandbox();
    const attach: Attach = (container) => ({
      ...sandbox.attach(container),
      stderr: (async function* () {
        yield new TextEncoder().encode(`${"log line\n".repeat(4000)}end-of-log\n`);
      })(),
    });
    const session = await openQaSession({ ...env, profile: "default", ...sandbox, attach });
    await session.close();
    const store = openTraceStore({ home: env.home });
    const event = store.listEvents(session.runId).find((e) => e.type === "stderr");
    store.close();
    expect(event?.message).toContain("end-of-log");
  });

  test("refuses calls beyond the profile budget", async () => {
    const env = workspace();
    const session = await openQaSession({ ...env, profile: "default", ...fakeSandbox(echo) });
    await session.callTool("echo", {});
    await session.callTool("echo", {});
    await expect(session.callTool("echo", {})).rejects.toThrow("budget");
    await session.close();
  });

  test("releases the sandbox and keeps evidence when a call hangs", async () => {
    const env = workspace();
    const sandbox = fakeSandbox((request, send) => {
      if (request.op === "call" && request.name === "echo") echo(request, send);
    });
    const session = await openQaSession({
      ...env,
      profile: "default",
      ...sandbox,
      graceMs: 20,
    });
    await session.callTool("echo", {});
    const result = await session.callTool("hang", {}, { timeoutMs: 20 });
    expect(result.isError).toBe(true);
    expect(result.protocolError).toContain("did not answer");
    expect(sandbox.commands.at(-1)).toStartWith("rm -f -v");
    const { run, calls } = stored(env.home, session.runId);
    expect(run?.status).toBe("error");
    expect(calls).toHaveLength(1);
  });

  test("closes the session when the caller cancels it", async () => {
    const env = workspace();
    const sandbox = fakeSandbox();
    const abort = new AbortController();
    const session = await openQaSession({
      ...env,
      profile: "default",
      ...sandbox,
      signal: abort.signal,
    });
    const pending = session.callTool("hang", {});
    abort.abort();
    expect((await pending).protocolError).toContain("cancelled");
    await session.close();
    expect(stored(env.home, session.runId).run?.errorMessage).toContain("cancelled");
  });

  test("reaps an expired session left behind by a dead host", async () => {
    const env = workspace();
    const store = openTraceStore({ home: env.home });
    store.createRun({
      id: "qa-old",
      agent: "qa",
      scenarioName: "s",
      prompt: "p",
      workspaceSrc: "w",
    });
    store.close();
    const sandbox = fakeSandbox();
    const docker: Docker = async (args) =>
      args[0] === "ps"
        ? { exitCode: 0, stdout: "tracecage-qa-old|1\n", stderr: "" }
        : sandbox.docker(args);
    const session = await openQaSession({
      ...env,
      profile: "default",
      docker,
      attach: sandbox.attach,
    });
    await session.close();
    expect(sandbox.commands).toContain("rm -f -v tracecage-qa-old");
    expect(stored(env.home, "qa-old").run?.status).toBe("error");
  });
});

describe("scenario verdict", () => {
  const report = (verdict: "pass" | "fail") => ({
    version: 1 as const,
    scenario: "deny write",
    traceId: "t",
    verdict,
    checks: [{ step: "write", type: "error", verdict, expected: { error: true }, actual: "ok" }],
  });

  async function conclude(verdict: "pass" | "fail") {
    const { root, home, driverBundle } = workspace();
    const sandbox = fakeSandbox();
    const session = await openQaSession({
      root,
      home,
      driverBundle,
      profile: "default",
      scenario: "deny write",
      docker: sandbox.docker,
      attach: sandbox.attach,
    });
    session.conclude(report(verdict));
    await session.close();
    const store = openTraceStore({ home });
    try {
      return { run: store.getRun(session.runId), events: store.listEvents(session.runId) };
    } finally {
      store.close();
    }
  }

  test("a failed verdict is stored with its checks and never reads as success", async () => {
    const { run, events } = await conclude("fail");
    expect(run).toMatchObject({
      scenarioName: "deny write",
      status: "error",
      errorClass: null,
      errorMessage: "QA verdict: fail (1 of 1 checks did not pass)",
    });
    expect(events.find((e) => e.type === "qa_check")?.message).toStartWith("fail write error ");
  });

  test("a passing verdict stays a success", async () => {
    const { run } = await conclude("pass");
    expect(run).toMatchObject({ status: "success", errorMessage: null });
  });
});
