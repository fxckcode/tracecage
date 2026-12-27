import { describe, expect, test } from "bun:test";
import { type QaCallResult, type QaDriver, evaluateQaScenario } from "../src/index.js";

const scenario = (benchmark: Record<string, unknown>) => ({
  version: 1,
  name: "latency",
  objective: "measure a read",
  steps: [{ id: "read", tool: "read", expect: [{ type: "equals", value: "ok" }] }],
  benchmark: { step: "read", ...benchmark },
});

/** Call `i` (0 is the functional run) takes `i` ms; no real time passes. */
function driver(respond: (i: number) => Partial<QaCallResult> = () => ({})) {
  const state = { calls: 0, inFlight: 0, peak: 0 };
  const fake: QaDriver = {
    listTools: async () => [{ name: "read", inputSchema: {} }],
    callTool: async () => {
      const i = state.calls++;
      state.peak = Math.max(state.peak, ++state.inFlight);
      await Promise.resolve();
      state.inFlight--;
      return {
        isError: false,
        content: [{ type: "text", text: "ok" }],
        latencyMs: i,
        ...respond(i),
      };
    },
  };
  return { driver: fake, state };
}

/** A clock that advances 2000 ms between consecutive reads. */
const clock = () => {
  let time = -2000;
  return () => {
    time += 2000;
    return time;
  };
};

describe("benchmark metrics", () => {
  test("samples expected invalid params rejections against the same checks", async () => {
    const fake = driver(() => ({
      isError: true,
      errorKind: "json_rpc",
      protocolError: "invalid params",
    }));
    const result = await evaluateQaScenario(
      {
        ...scenario({ samples: 2, warmup: 0 }),
        steps: [
          { id: "read", tool: "read", expect: [{ type: "error", contains: "invalid params" }] },
        ],
      },
      { driver: fake.driver, now: clock() },
    );
    expect(result.metrics).toMatchObject({ errors: 0, p50Ms: 1 });
  });
  test("computes nearest-rank percentiles and throughput, excluding warm-up", async () => {
    const fake = driver();
    const result = await evaluateQaScenario(scenario({ samples: 20, warmup: 5, concurrency: 4 }), {
      driver: fake.driver,
      now: clock(),
    });
    // Measured calls are numbers 6..25, after the functional run and five warm-ups.
    expect(result.metrics).toEqual({
      step: "read",
      verdict: null,
      samples: 20,
      warmup: 5,
      concurrency: 4,
      errors: 0,
      errorRate: 0,
      p50Ms: 15,
      p95Ms: 24,
      p99Ms: null,
      throughputPerSecond: 10,
      budgets: [],
    });
    expect(fake.state).toMatchObject({ calls: 26, peak: 4 });
  });

  test("insufficient samples leave a percentile budget inconclusive", async () => {
    const result = await evaluateQaScenario(
      scenario({ samples: 19, budgets: { p50Ms: 100, p95Ms: 100 } }),
      { driver: driver().driver },
    );
    expect(result.metrics?.p95Ms).toBeNull();
    expect(result.metrics?.budgets.map((b) => b.verdict)).toEqual(["pass", "inconclusive"]);
    expect(result.metrics?.verdict).toBe("inconclusive");
    expect(result.verdict).toBe("pass");
  });

  test("a blown budget does not change the functional verdict", async () => {
    const result = await evaluateQaScenario(
      scenario({
        samples: 4,
        budgets: { p50Ms: 1, errorRate: 0.1, minThroughputPerSecond: 100 },
      }),
      {
        driver: driver((i) => (i === 1 ? { protocolError: "timed out" } : {})).driver,
        now: clock(),
      },
    );
    expect(result.verdict).toBe("pass");
    expect(result.metrics).toMatchObject({ errors: 1, errorRate: 0.25, verdict: "fail" });
    expect(result.metrics?.budgets.map((b) => [b.budget, b.verdict])).toEqual([
      ["p50Ms", "fail"],
      ["errorRate", "fail"],
      ["minThroughputPerSecond", "fail"],
    ]);
  });

  test("a wrong sample counts as an error", async () => {
    const wrong = driver((i) => (i === 2 ? { content: [{ type: "text", text: "no" }] } : {}));
    const result = await evaluateQaScenario(scenario({ samples: 2 }), { driver: wrong.driver });
    expect(result.metrics).toMatchObject({ errors: 1, p50Ms: null });
  });

  test("does not time a step that is not functionally correct", async () => {
    const fake = driver(() => ({ isError: true }));
    const result = await evaluateQaScenario(scenario({ samples: 20 }), { driver: fake.driver });
    expect(fake.state.calls).toBe(1);
    expect(result.verdict).toBe("fail");
    expect(result.metrics).toMatchObject({ verdict: "inconclusive", p50Ms: null });
  });

  test("cancellation stops sampling", async () => {
    const controller = new AbortController();
    const fake = driver((i) => {
      if (i === 3) controller.abort();
      return {};
    });
    const result = await evaluateQaScenario(scenario({ samples: 100 }), {
      driver: fake.driver,
      signal: controller.signal,
    });
    expect(fake.state.calls).toBe(4);
    expect(result.verdict).toBe("execution_error");
    expect(result.metrics).toMatchObject({ verdict: "execution_error", reason: "cancelled" });
  });

  test("rejects a benchmark of an unknown step", async () => {
    const fake = driver();
    const result = await evaluateQaScenario(scenario({ step: "nope", samples: 1 }), {
      driver: fake.driver,
    });
    expect(result.verdict).toBe("execution_error");
    expect(fake.state.calls).toBe(0);
  });
});
