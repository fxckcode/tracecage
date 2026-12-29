import { describe, expect, test } from "bun:test";
import {
  type QaCallOptions,
  type QaCallResult,
  type QaDriver,
  type WorkspaceDiff,
  evaluateQaScenario,
} from "../src/index.js";

type Handler = (
  args: Record<string, unknown>,
  options?: QaCallOptions,
) => Partial<QaCallResult> | Promise<Partial<QaCallResult>>;

function fakeDriver(tools: Record<string, Handler>) {
  const calls: string[] = [];
  const driver: QaDriver = {
    listTools: async () => Object.keys(tools).map((name) => ({ name, inputSchema: {} })),
    callTool: async (name, args, options) => {
      calls.push(name);
      const result = await tools[name]?.(args, options);
      return { isError: false, content: [], latencyMs: 1, ...result };
    },
  };
  return { driver, calls };
}

const text = (value: string) => [{ type: "text", text: value }];

const validator: Handler = ({ input }) =>
  typeof input === "string"
    ? { content: text(JSON.stringify({ valid: true })) }
    : { isError: true, content: text("input must be a string") };

const validatorScenario = {
  version: 1,
  name: "validator",
  objective: "accepts strings, rejects anything else",
  steps: [
    {
      id: "valid",
      tool: "validate",
      args: { input: "abc" },
      expect: [{ type: "success" }, { type: "equals", path: "valid", value: true }],
    },
    {
      id: "malformed",
      tool: "validate",
      args: { input: 7 },
      expect: [{ type: "error", contains: "must be a string" }],
    },
  ],
};

const oneStep = (expectations: unknown[]) => ({
  version: 1,
  name: "one",
  objective: "one step",
  steps: [{ id: "s", tool: "t", expect: expectations }],
});

const run = (scenario: unknown, handler: Handler, extra = {}) =>
  evaluateQaScenario(scenario, { driver: fakeDriver({ t: handler }).driver, ...extra });

describe("output and error checks", () => {
  test("a read-only validator passes, including the expected rejection", async () => {
    const result = await evaluateQaScenario(validatorScenario, {
      driver: fakeDriver({ validate: validator }).driver,
      traceId: "trace-1",
    });
    expect(result.verdict).toBe("pass");
    expect(result.version).toBe(1);
    expect(result.traceId).toBe("trace-1");
    expect(result.checks.map((c) => [c.step, c.type, c.verdict])).toEqual([
      ["valid", "success", "pass"],
      ["valid", "equals", "pass"],
      ["malformed", "error", "pass"],
    ]);
    expect(result).not.toHaveProperty("metrics");
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  test("an incorrect response fails with expected and actual", async () => {
    const result = await run(oneStep([{ type: "equals", path: "valid", value: true }]), () => ({
      structuredContent: { valid: false },
    }));
    expect(result.verdict).toBe("fail");
    expect(result.checks[0]).toMatchObject({ expected: true, actual: false });
  });

  test("an accepted malformed input fails the expected error", async () => {
    const result = await run(oneStep([{ type: "error" }]), () => ({ content: text("ok") }));
    expect(result.verdict).toBe("fail");
  });

  test("an unexpected tool error fails a value check", async () => {
    const result = await run(oneStep([{ type: "contains", value: "boom" }]), () => ({
      isError: true,
      content: text("boom"),
    }));
    expect(result.verdict).toBe("fail");
  });

  test.each([
    ["no output", {}],
    ["missing field", { structuredContent: { other: 1 } }],
    ["oversized output", { content: text("x".repeat(300_000)) }],
  ])("missing evidence is inconclusive: %s", async (_name, response) => {
    const result = await run(
      oneStep([{ type: "equals", path: "valid", value: true }]),
      () => response,
    );
    expect(result.verdict).toBe("inconclusive");
  });

  test("a protocol failure is an execution error, even when an error is expected", async () => {
    const result = await run(oneStep([{ type: "error" }]), () => ({
      isError: true,
      protocolError: "timed out",
    }));
    expect(result.verdict).toBe("execution_error");
  });

  test("a driver that throws is an execution error and later steps do not run", async () => {
    const { driver, calls } = fakeDriver({
      t: () => {
        throw new Error("crashed");
      },
    });
    const step = { tool: "t", expect: [{ type: "success" }] };
    const result = await evaluateQaScenario(
      {
        ...oneStep([]),
        steps: [
          { ...step, id: "a" },
          { ...step, id: "b" },
        ],
      },
      { driver },
    );
    expect(calls).toEqual(["t"]);
    expect(result.checks.map((c) => c.verdict)).toEqual(["execution_error", "inconclusive"]);
    expect(result.verdict).toBe("execution_error");
  });

  test("evidence is redacted and bounded", async () => {
    const result = await run(
      oneStep([
        { type: "equals", path: "password", value: "expected-pass" },
        { type: "equals", path: "note", value: "literal-secret-1" },
        { type: "equals", path: "big", value: "" },
      ]),
      () => ({
        structuredContent: {
          password: "hunter2-hunter2",
          note: "see literal-secret-1 now",
          big: "y".repeat(100_000),
        },
      }),
      { redaction: { secrets: ["literal-secret-1"] } },
    );
    const json = JSON.stringify(result);
    expect(json).not.toContain("hunter2");
    expect(json).not.toContain("expected-pass");
    expect(json).not.toContain("literal-secret-1");
    expect(json.length).toBeLessThan(10_000);
  });
});

describe("validation before execution", () => {
  const step = { id: "s", tool: "t", expect: [{ type: "success" }] };
  test.each([
    ["unknown check type", { ...oneStep([{ type: "script", code: "1" }]) }],
    ["unknown field", { ...oneStep([{ type: "success" }]), script: "rm" }],
    ["no assertion", { version: 1, name: "n", objective: "o" }],
    ["duplicate step ids", { ...oneStep([]), steps: [step, step] }],
    ["unbounded steps", { ...oneStep([]), steps: Array(51).fill(step) }],
  ])("rejects %s without calling the target", async (_name, scenario) => {
    const { driver, calls } = fakeDriver({ t: () => ({}) });
    const result = await evaluateQaScenario(scenario, { driver });
    expect(result.verdict).toBe("execution_error");
    expect(result.error).toBeString();
    expect(calls).toEqual([]);
  });

  test.each([
    ["not discovered", { delete_all: () => ({}) }, undefined],
    ["not allowed by policy", { t: () => ({}) }, ["other"]],
  ])("rejects a tool %s before running anything", async (_name, tools, allowedTools) => {
    const { driver, calls } = fakeDriver(tools);
    const result = await evaluateQaScenario(oneStep([{ type: "success" }]), {
      driver,
      allowedTools,
    });
    expect(result.verdict).toBe("execution_error");
    expect(calls).toEqual([]);
  });
});

describe("timeout and cancellation", () => {
  test("passes the step timeout and signal to the driver", async () => {
    let seen: QaCallOptions | undefined;
    const scenario = {
      ...oneStep([]),
      steps: [{ id: "s", tool: "t", timeoutMs: 50, expect: [{ type: "success" }] }],
    };
    const controller = new AbortController();
    await run(
      scenario,
      (_args, options) => {
        seen = options;
        return {};
      },
      { signal: controller.signal },
    );
    expect(seen).toEqual({ timeoutMs: 50, signal: controller.signal });
  });

  test("cancellation ends the run even if the driver ignores it", async () => {
    const controller = new AbortController();
    const result = await run(
      oneStep([{ type: "success" }]),
      () => {
        controller.abort();
        return new Promise<never>(() => {});
      },
      { signal: controller.signal },
    );
    expect(result.verdict).toBe("execution_error");
    expect(result.checks[0]?.reason).toBe("cancelled");
  });
});

const diffOf = (patch: string, added: number, modified = 0, deleted = 0): WorkspaceDiff => ({
  filesAdded: added,
  filesModified: modified,
  filesDeleted: deleted,
  patch,
});
const added = (path: string, line = "hi") =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`;

describe("workspace and tool call checks", () => {
  const plugin = {
    version: 1,
    name: "plugin",
    objective: "creates only the expected file",
    checks: [
      { type: "workspace", added: ["out/report.txt"] },
      { type: "tool_calls", tool: "create_report", max: 1 },
      { type: "tool_calls", tool: "delete_report", max: 0 },
    ],
  };
  const judge = (workspaceDiff?: WorkspaceDiff, toolCalls?: { name: string }[]) =>
    evaluateQaScenario(plugin, {
      driver: fakeDriver({}).driver,
      collectEvidence: async () => ({ workspaceDiff, toolCalls }),
    });

  test("passes on exactly the expected effects", async () => {
    const result = await judge(diffOf(added("out/report.txt"), 1), [{ name: "create_report" }]);
    expect(result.verdict).toBe("pass");
  });

  test("fails on an extra file or a forbidden call", async () => {
    const result = await judge(diffOf(added("out/report.txt") + added("extra"), 2), [
      { name: "create_report" },
      { name: "delete_report" },
    ]);
    expect(result.checks.map((c) => c.verdict)).toEqual(["fail", "pass", "fail"]);
  });

  test("a patch line cannot spoof the changed path", async () => {
    const result = await judge(diffOf(added("evil", "+ b/out/report.txt"), 1), []);
    expect(result.checks[0]).toMatchObject({ verdict: "fail", actual: { added: ["evil"] } });
  });

  test("tells modified and deleted files apart", async () => {
    const patch =
      "diff --git a/m b/m\n--- a/m\n+++ b/m\n@@ -1 +1 @@\n-a\n+b\n" +
      "diff --git a/d d/x b/d d/x\ndeleted file mode 100644\n";
    const result = await evaluateQaScenario(
      { ...plugin, checks: [{ type: "workspace", modified: ["m"], deleted: ["d d/x"] }] },
      {
        driver: fakeDriver({}).driver,
        collectEvidence: async () => ({ workspaceDiff: diffOf(patch, 0, 1, 1) }),
      },
    );
    expect(result.verdict).toBe("pass");
  });

  test("missing or incomplete evidence is inconclusive", async () => {
    expect((await judge()).checks.map((c) => c.verdict)).toEqual([
      "inconclusive",
      "inconclusive",
      "inconclusive",
    ]);
    const truncated = await judge(diffOf("", 1), []);
    expect(truncated.checks[0]?.verdict).toBe("inconclusive");
  });

  test("a failing evidence collector is an execution error", async () => {
    const result = await evaluateQaScenario(plugin, {
      driver: fakeDriver({}).driver,
      collectEvidence: async () => {
        throw new Error("no diff");
      },
    });
    expect(result.verdict).toBe("execution_error");
  });

  test("direct runs count the calls made by the steps", async () => {
    const scenario = {
      ...oneStep([{ type: "success" }]),
      checks: [{ type: "tool_calls", tool: "t", max: 1 }],
    };
    expect((await run(scenario, () => ({}))).verdict).toBe("pass");
  });

  test("two controllers replaying a case get the same assertions", async () => {
    const replay = async (latencyMs: number) =>
      evaluateQaScenario(validatorScenario, {
        driver: fakeDriver({ validate: (args) => ({ ...validator(args), latencyMs }) }).driver,
      });
    const [first, second] = [await replay(3), await replay(900)];
    expect(second.checks).toEqual(first.checks);
    expect(second.traceId).not.toBe(first.traceId);
  });
});

describe("hostile nesting", () => {
  const nest = "[".repeat(100_000) + "]".repeat(100_000);
  const deep = () => {
    let node: unknown = [];
    for (let i = 0; i < 100_000; i++) node = [node];
    return node;
  };

  test.each([
    ["equals on deep text", { type: "equals", value: [] }, { content: text(nest) }],
    [
      "contains at a path to a deep value",
      { type: "contains", path: "a", value: "[" },
      { content: text(`{"a":${nest}}`) },
    ],
    ["deep structured content", { type: "equals", value: [] }, { structuredContent: deep() }],
  ])("is inconclusive: %s", async (_name, check, response) => {
    const result = await run(oneStep([check]), () => response);
    expect(result.verdict).toBe("inconclusive");
    expect(JSON.stringify(result).length).toBeLessThan(10_000);
  });

  test.each([
    ["value", oneStep([{ type: "equals", value: deep() }])],
    ["args", { ...oneStep([]), steps: [{ id: "s", tool: "t", args: { a: deep() } }] }],
  ])("rejects a deeply nested scenario %s", async (_name, scenario) => {
    const result = await run(scenario, () => ({}));
    expect(result.verdict).toBe("execution_error");
    expect(result.error).toContain("nested too deeply");
  });
});

describe("redaction survives path extraction", () => {
  const secret = "hunter2hunter2";
  const data = { data: { user: "u", password: secret } };
  const credentials = { credentials: { user: secret } };

  test.each([
    ["contains at a parent path", { type: "contains", path: "data", value: "u" }, data],
    [
      "equals below a sensitive key",
      { type: "equals", path: "credentials.user", value: "x" },
      credentials,
    ],
    [
      "contains below a sensitive key",
      { type: "contains", path: "credentials.user", value: "h" },
      credentials,
    ],
    ["contains without a path", { type: "contains", value: "user" }, data],
    ["a failed error check", { type: "error" }, data],
    ["an error message", { type: "error", contains: "nope" }, data],
    [
      "a JSON string at a path",
      { type: "equals", path: "body", value: "x" },
      { body: JSON.stringify(data) },
    ],
  ])("%s", async (_name, check, output) => {
    const result = await run(oneStep([check]), () => ({
      isError: "contains" in check && check.type === "error",
      content: text(JSON.stringify(output)),
    }));
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});

describe("negative and count checks", () => {
  const rows: Handler = () => ({
    content: text("2 rows"),
    structuredContent: { rows: [{ name: "a" }, { name: "b" }], note: 'say "hi"' },
  });
  const verdict = async (check: unknown) => (await run(oneStep([check]), rows)).verdict;

  test("not_contains searches the whole response, structured content included", async () => {
    expect(await verdict({ type: "not_contains", value: "secret" })).toBe("pass");
    expect(await verdict({ type: "not_contains", value: "rows" })).toBe("fail");
    expect(await verdict({ type: "not_contains", value: 'say "hi"' })).toBe("fail");
    expect(await verdict({ type: "not_contains", path: "rows", value: "b" })).toBe("fail");
  });

  test("a missing path proves nothing", async () => {
    for (const type of ["not_contains", "not_equals"]) {
      expect(await verdict({ type, path: "nope", value: "x" })).toBe("inconclusive");
    }
    expect(await verdict({ type: "count", path: "note", min: 0 })).toBe("inconclusive");
  });

  test("not_equals and count", async () => {
    expect(await verdict({ type: "not_equals", path: "note", value: "x" })).toBe("pass");
    expect(await verdict({ type: "count", path: "rows", equals: 2 })).toBe("pass");
    expect(await verdict({ type: "count", path: "rows", max: 1 })).toBe("fail");
    expect(await verdict({ type: "count", path: "rows" })).toBe("execution_error");
  });

  test("tools checks what is listed and what is not", async () => {
    const listed = async (check: object) => {
      const { driver } = fakeDriver({ read: rows, write: rows });
      const scenario = {
        version: 1,
        name: "tools",
        objective: "exposure",
        checks: [{ type: "tools", ...check }],
      };
      return (await evaluateQaScenario(scenario, { driver })).verdict;
    };
    expect(await listed({ present: ["read"], absent: ["drop"] })).toBe("pass");
    expect(await listed({ absent: ["write"] })).toBe("fail");
    expect(await listed({ only: ["write", "read"] })).toBe("pass");
    expect(await listed({ only: ["read"] })).toBe("fail");
  });
});

describe("passing data between steps", () => {
  const scenario = (from: string) => ({
    version: 1,
    name: "approve",
    objective: "approve what was proposed",
    steps: [
      { id: "propose", tool: "propose", expect: [{ type: "success" }] },
      {
        id: "approve",
        tool: "approve",
        args: { ids: [{ $from: from }] },
        expect: [{ type: "success" }],
      },
    ],
  });
  const tools = () => {
    const seen: unknown[] = [];
    const fake = fakeDriver({
      propose: () => ({ content: text(JSON.stringify({ changeId: 41 })) }),
      approve: (args) => {
        seen.push(args);
        return {};
      },
    });
    return { ...fake, seen };
  };

  test("an argument takes the value an earlier step returned", async () => {
    const { driver, seen } = tools();
    const result = await evaluateQaScenario(scenario("propose.changeId"), { driver });
    expect(result.verdict).toBe("pass");
    expect(seen).toEqual([{ ids: [41] }]);
  });

  test("a value that is not there leaves the step unrun and inconclusive", async () => {
    const { driver, calls } = tools();
    const result = await evaluateQaScenario(scenario("propose.nope"), { driver });
    expect(result.verdict).toBe("inconclusive");
    expect(calls).toEqual(["propose"]);
  });

  test("output too deep to walk is not passed on whole", async () => {
    let deep: unknown = { changeId: 1 };
    for (let i = 0; i < 70; i++) deep = [deep];
    const fake = fakeDriver({
      propose: () => ({ structuredContent: deep }),
      approve: () => ({}),
    });
    const result = await evaluateQaScenario(scenario("propose.0"), { driver: fake.driver });
    expect(fake.calls).toEqual(["propose"]);
    expect(result.verdict).toBe("inconclusive");
  });

  test("only an earlier step can be referred to", async () => {
    const result = await evaluateQaScenario(scenario("approve.id"), { driver: tools().driver });
    expect(result.error).toContain("not an earlier step");
  });
});

describe("max_bytes check", () => {
  test("passes within ceiling and fails above ceiling, counting UTF-8 bytes", async () => {
    const small = await run(oneStep([{ type: "max_bytes", limit: 100 }]), () => ({
      content: text("hi"),
    }));
    expect(small.verdict).toBe("pass");

    const multiByte = await run(oneStep([{ type: "max_bytes", path: "msg", limit: 6 }]), () => ({
      structuredContent: { msg: "éééé" }, // 4 chars, 8 UTF-8 bytes
    }));
    expect(multiByte.verdict).toBe("fail");
    expect(multiByte.checks[0]).toMatchObject({ expected: { maxBytes: 6 }, actual: 8 });
  });

  test("fails cleanly on responses larger than the 256 KiB value-check guard", async () => {
    const big = await run(oneStep([{ type: "max_bytes", limit: 1024 }]), () => ({
      content: text("x".repeat(300_000)),
    }));
    expect(big.verdict).toBe("fail");
    expect(Number(big.checks[0]?.actual)).toBeGreaterThan(300_000);
  });

  test("scopes to path, returns inconclusive when missing, and works on expected errors", async () => {
    const scoped = await run(oneStep([{ type: "max_bytes", path: "a", limit: 10 }]), () => ({
      structuredContent: { a: "ok", huge: "x".repeat(1000) },
    }));
    expect(scoped.verdict).toBe("pass");

    const missingPath = await run(
      oneStep([{ type: "max_bytes", path: "missing", limit: 10 }]),
      () => ({ structuredContent: { a: "ok" } }),
    );
    expect(missingPath.verdict).toBe("inconclusive");

    const onError = await run(
      oneStep([{ type: "error" }, { type: "max_bytes", limit: 200 }]),
      () => ({ isError: true, content: text("bad input") }),
    );
    expect(onError.verdict).toBe("pass");
  });
});

describe("stable_schema check", () => {
  test("passes when values, key order, and array lengths change but shape stays identical", async () => {
    const responses = [
      { structuredContent: { id: 1, ts: "a", items: [{ name: "x" }] } },
      { structuredContent: { items: [{ name: "y" }, { name: "z" }], ts: "b", id: 2 } },
      { structuredContent: { ts: "c", id: 3, items: [{ name: "w" }] } },
    ];
    let i = 0;
    const { driver, calls } = fakeDriver({ t: () => responses[i++] ?? {} });
    const result = await evaluateQaScenario(
      oneStep([
        { type: "stable_schema", repeats: 2 },
        { type: "stable_schema", path: "items", repeats: 1 },
      ]),
      { driver },
    );
    expect(result.verdict).toBe("pass");
    expect(calls).toHaveLength(3);
  });

  test.each([
    ["added key", { structuredContent: { id: 1 } }, { structuredContent: { id: 1, extra: true } }],
    ["dropped key", { structuredContent: { id: 1, ok: true } }, { structuredContent: { id: 1 } }],
    ["type change", { structuredContent: { id: 1 } }, { structuredContent: { id: "1" } }],
    [
      "array item type change",
      { structuredContent: { items: [1, 2] } },
      { structuredContent: { items: [1, "2"] } },
    ],
    ["isError flip", { structuredContent: { id: 1 } }, { isError: true, content: text("err") }],
  ])("fails on %s", async (_name, first, second) => {
    let i = 0;
    const result = await run(oneStep([{ type: "stable_schema" }]), () =>
      i++ === 0 ? first : second,
    );
    expect(result.verdict).toBe("fail");
    expect(result.checks[0]?.reason).toContain("schema changed on repeat call 1");
  });

  test("handles path presence and repeat execution errors", async () => {
    const missingAll = await run(oneStep([{ type: "stable_schema", path: "nope" }]), () => ({
      structuredContent: { a: 1 },
    }));
    expect(missingAll.verdict).toBe("inconclusive");

    let i = 0;
    const vanished = await run(oneStep([{ type: "stable_schema", path: "a" }]), () =>
      i++ === 0 ? { structuredContent: { a: 1 } } : { structuredContent: {} },
    );
    expect(vanished.verdict).toBe("fail");

    let j = 0;
    const { driver, calls } = fakeDriver({
      t: () => {
        if (j++ === 1) throw new Error("boom");
        return { structuredContent: { a: 1 } };
      },
    });
    const errored = await evaluateQaScenario(
      {
        ...oneStep([]),
        steps: [
          { id: "s1", tool: "t", expect: [{ type: "stable_schema" }] },
          { id: "s2", tool: "t", expect: [{ type: "success" }] },
        ],
      },
      { driver },
    );
    expect(calls).toEqual(["t", "t"]);
    expect(errored.checks.map((c) => c.verdict)).toEqual(["execution_error", "inconclusive"]);
  });
});

describe("no_env_leak check", () => {
  test("passes on a clean error payload", async () => {
    const result = await run(
      oneStep([{ type: "error" }, { type: "no_env_leak" }]),
      () => ({ isError: true, content: text("invalid parameter") }),
      { env: { API_TOKEN: "super-secret-value" } },
    );
    expect(result.verdict).toBe("pass");
  });

  test("fails without exposing raw secrets for env values, KEY=VALUE, secrets, and patterns", async () => {
    const secretVal = "my-secret-env-value-99";
    const extraSecret = "extra-redacted-secret-12";
    const skToken = "sk-abcdefghijklmnopqrstuvwx";
    const result = await run(
      oneStep([{ type: "error" }, { type: "no_env_leak" }]),
      () => ({
        isError: true,
        content: text(`dump ${secretVal} ROLE=root ${extraSecret} Bearer ${skToken}`),
      }),
      {
        env: { DB_PASS: secretVal, ROLE: "root" },
        redaction: { secrets: [extraSecret] },
      },
    );
    expect(result.verdict).toBe("fail");
    const check = result.checks[1];
    expect(check?.actual).toEqual({
      leaked: ["DB_PASS", "ROLE", "credential_pattern", "secret"],
    });
    const json = JSON.stringify(result);
    expect(json).not.toContain(secretVal);
    expect(json).not.toContain("ROLE=root");
    expect(json).not.toContain(extraSecret);
    expect(json).not.toContain(skToken);
  });

  test("supports vars scoping, unknown vars as inconclusive, and scanning >256 KiB payloads", async () => {
    const scoped = await run(
      oneStep([{ type: "error" }, { type: "no_env_leak", vars: ["SHORT"] }]),
      () => ({ isError: true, content: text("val=abc") }),
      { env: { SHORT: "abc" } },
    );
    expect(scoped.checks[1]).toMatchObject({ verdict: "fail", actual: { leaked: ["SHORT"] } });

    const unknown = await run(
      oneStep([{ type: "no_env_leak", vars: ["MISSING_VAR"] }]),
      () => ({ content: text("ok") }),
      { env: { OTHER: "secret123" } },
    );
    expect(unknown.verdict).toBe("inconclusive");

    const huge = await run(
      oneStep([{ type: "error" }, { type: "no_env_leak" }]),
      () => ({
        isError: true,
        content: text(`${"x".repeat(300_000)} leaky-secret-token`),
      }),
      { env: { TOKEN: "leaky-secret-token" } },
    );
    expect(huge.checks[1]).toMatchObject({ verdict: "fail", actual: { leaked: ["TOKEN"] } });
    expect(JSON.stringify(huge)).not.toContain("leaky-secret-token");
  });
});

describe("outside_writes check", () => {
  const outsideScenario = (allowed: string[] = []) => ({
    version: 1,
    name: "outside",
    objective: "no unexpected writes outside workspace",
    checks: [{ type: "outside_writes", allowed }],
  });

  test("passes when clean and respects exact and dir/ prefix allowed rules", async () => {
    const clean = await evaluateQaScenario(outsideScenario(), {
      driver: fakeDriver({}).driver,
      collectEvidence: async () => ({ outsideWrites: { added: [], modified: [], deleted: [] } }),
    });
    expect(clean.verdict).toBe("pass");

    const allowed = await evaluateQaScenario(outsideScenario(["/tmp/cache/", "/home/node/.ok"]), {
      driver: fakeDriver({}).driver,
      collectEvidence: async () => ({
        outsideWrites: {
          added: ["/tmp/cache", "/tmp/cache/a.bin", "/home/node/.ok"],
          modified: [],
          deleted: [],
        },
      }),
    });
    expect(allowed.verdict).toBe("pass");
  });

  test("fails on unexpected outside writes and is inconclusive when evidence is missing", async () => {
    const dirty = await evaluateQaScenario(outsideScenario(["/tmp/allowed.txt"]), {
      driver: fakeDriver({}).driver,
      collectEvidence: async () => ({
        outsideWrites: {
          added: ["/tmp/allowed.txt", "/tmp/evil.txt"],
          modified: ["/home/node/.bashrc"],
          deleted: ["/tmp/old.txt"],
        },
      }),
    });
    expect(dirty.verdict).toBe("fail");
    expect(dirty.checks[0]?.actual).toEqual({
      added: ["/tmp/evil.txt"],
      modified: ["/home/node/.bashrc"],
      deleted: ["/tmp/old.txt"],
    });

    const missing = await evaluateQaScenario(outsideScenario(), {
      driver: fakeDriver({}).driver,
      collectEvidence: async () => ({}),
    });
    expect(missing.verdict).toBe("inconclusive");
  });
});

describe("leak, schema and size checks: cases that must not slip", () => {
  test("a secret in a protocol error fails, although the reported error is redacted", async () => {
    const result = await run(
      oneStep([{ type: "no_env_leak" }]),
      () => ({
        isError: true,
        protocolError: "bad config: [REDACTED]",
        rawError: "bad config: hunter2-token",
      }),
      { env: { API_KEY: "hunter2-token" } },
    );
    expect(result.checks[0]?.verdict).toBe("fail");
    expect(JSON.stringify(result)).not.toContain("hunter2-token");
  });

  test("a secret shown only by a repeat call fails", async () => {
    let calls = 0;
    const result = await run(
      oneStep([{ type: "stable_schema" }, { type: "no_env_leak" }]),
      () => ({ content: text(calls++ ? "hunter2-token" : "ok") }),
      { env: { API_KEY: "hunter2-token" } },
    );
    expect(result.verdict).toBe("fail");
  });

  test("an empty list keeps the schema, but does not hide a later change", async () => {
    const verdict = async (lists: unknown[][]) => {
      let calls = 0;
      const check = oneStep([{ type: "stable_schema", repeats: lists.length - 1 }]);
      const handler = () => ({ structuredContent: { items: lists[calls++] } });
      return (await run(check, handler)).verdict;
    };
    expect(await verdict([[{ a: 1 }], []])).toBe("pass");
    expect(await verdict([[], [{ a: 1 }], [{ a: "x" }]])).toBe("fail");
  });

  test("repeat calls are not counted by tool_calls", async () => {
    const scenario = {
      ...oneStep([{ type: "stable_schema", repeats: 3 }]),
      checks: [{ type: "tool_calls", tool: "t", max: 1 }],
    };
    expect((await run(scenario, () => ({ content: text("ok") }))).verdict).toBe("pass");
  });

  test("an oversized value at a path fails instead of being left unjudged", async () => {
    const check = oneStep([{ type: "max_bytes", path: "blob", limit: 10 }]);
    const handler = () => ({ structuredContent: { blob: "x".repeat(300_000) } });
    expect((await run(check, handler)).verdict).toBe("fail");
  });
});
