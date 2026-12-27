import { z } from "zod";

const MAX_TIMEOUT_MS = 300_000;

const id = z.string().min(1).max(100);
const path = z.string().min(1).max(500);
const count = z.number().int().min(0).max(10_000);

const stepCheck = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("success") }),
  /** An expected rejection: the tool must answer with `isError`. */
  z.strictObject({ type: z.literal("error"), contains: z.string().min(1).optional() }),
  z.strictObject({ type: z.literal("equals"), path: path.optional(), value: z.json() }),
  z.strictObject({ type: z.literal("contains"), path: path.optional(), value: z.string().min(1) }),
]);

const scenarioCheck = z.discriminatedUnion("type", [
  /** Calls to one tool; at least one unless `max` is 0 or `min` says otherwise. */
  z.strictObject({
    type: z.literal("tool_calls"),
    tool: id,
    min: count.optional(),
    max: count.optional(),
  }),
  /** The exact set of changed workspace paths; an omitted list means none. */
  z.strictObject({
    type: z.literal("workspace"),
    added: z.array(path).max(1000).default([]),
    modified: z.array(path).max(1000).default([]),
    deleted: z.array(path).max(1000).default([]),
  }),
]);

const step = z.strictObject({
  id,
  tool: id,
  args: z.record(z.string(), z.json()).default({}),
  timeoutMs: z.number().int().min(1).max(MAX_TIMEOUT_MS).default(30_000),
  expect: z.array(stepCheck).min(1).max(20),
});

const limitMs = z.number().positive().optional();

const benchmark = z.strictObject({
  step: id,
  samples: z.number().int().min(1).max(1000),
  warmup: z.number().int().min(0).max(100).default(0),
  concurrency: z.number().int().min(1).max(16).default(1),
  budgets: z
    .strictObject({
      p50Ms: limitMs,
      p95Ms: limitMs,
      p99Ms: limitMs,
      errorRate: z.number().min(0).max(1).optional(),
      minThroughputPerSecond: z.number().positive().optional(),
    })
    .optional(),
});

export const qaScenarioSchema = z
  .strictObject({
    version: z.literal(1),
    name: id,
    objective: z.string().min(1).max(2000),
    target: z.string().max(500).optional(),
    fixture: z.string().max(500).optional(),
    steps: z.array(step).max(50).default([]),
    checks: z.array(scenarioCheck).max(50).default([]),
    benchmark: benchmark.optional(),
  })
  .superRefine((scenario, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    if (scenario.steps.length + scenario.checks.length === 0) issue("nothing is asserted");
    if (new Set(scenario.steps.map((s) => s.id)).size !== scenario.steps.length) {
      issue("step ids must be unique");
    }
    const timed = scenario.benchmark?.step;
    if (timed !== undefined && !scenario.steps.some((s) => s.id === timed)) {
      issue(`benchmark step "${timed}" is not a step`);
    }
  });

export type QaScenario = z.infer<typeof qaScenarioSchema>;
export type QaBenchmark = NonNullable<QaScenario["benchmark"]>;
export type QaStep = QaScenario["steps"][number];
export type QaStepCheck = QaStep["expect"][number];
export type QaScenarioCheck = QaScenario["checks"][number];
