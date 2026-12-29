import { z } from "zod";

const MAX_TIMEOUT_MS = 300_000;

const id = z.string().min(1).max(100);
const path = z.string().min(1).max(500);
const count = z.number().int().min(0).max(10_000);
const toolNames = z.array(id).min(1).max(100);

const stepCheck = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("success") }),
  /** An expected rejection: the tool must answer with `isError`. */
  z.strictObject({ type: z.literal("error"), contains: z.string().min(1).optional() }),
  z.strictObject({ type: z.literal("equals"), path: path.optional(), value: z.json() }),
  z.strictObject({ type: z.literal("contains"), path: path.optional(), value: z.string().min(1) }),
  z.strictObject({ type: z.literal("not_equals"), path: path.optional(), value: z.json() }),
  /** Without a path, the whole response is searched, structured content included. */
  z.strictObject({
    type: z.literal("not_contains"),
    path: path.optional(),
    value: z.string().min(1),
  }),
  /** How many items the array at `path` (or the whole output) has. */
  z
    .strictObject({
      type: z.literal("count"),
      path: path.optional(),
      equals: count.optional(),
      min: count.optional(),
      max: count.optional(),
    })
    .refine((c) => (c.equals ?? c.min ?? c.max) !== undefined, "needs equals, min or max"),
  /** Ceiling on the UTF-8 byte size of the response (or the value at `path`). */
  z.strictObject({
    type: z.literal("max_bytes"),
    path: path.optional(),
    limit: z
      .number()
      .int()
      .min(0)
      // A response line over 1 MiB ends the session, so a larger ceiling could not be judged.
      .max(1024 * 1024),
  }),
  /** Repeat the identical call and assert the response keeps the same structural schema. */
  z.strictObject({
    type: z.literal("stable_schema"),
    path: path.optional(),
    repeats: z.number().int().min(1).max(10).default(1),
  }),
  /** Asserts that the response (including error payloads) does not leak env vars or credentials. */
  z.strictObject({
    type: z.literal("no_env_leak"),
    vars: z.array(id).min(1).max(100).optional(),
  }),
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
  /** Asserts no unexpected writes outside the disposable workspace; `allowed` permits exact paths or `dir/` prefixes. */
  z.strictObject({
    type: z.literal("outside_writes"),
    allowed: z.array(path).max(1000).default([]),
  }),
  /** What `tools/list` exposes; `only` is the exact set. */
  z
    .strictObject({
      type: z.literal("tools"),
      as: id.optional(),
      present: toolNames.optional(),
      absent: toolNames.optional(),
      only: toolNames.optional(),
    })
    .refine((c) => (c.present ?? c.absent ?? c.only) !== undefined, "names no tools"),
]);

const step = z.strictObject({
  id,
  tool: id,
  /** An identity of the profile. */
  as: id.optional(),
  args: z.record(z.string(), z.json()).default({}),
  timeoutMs: z.number().int().min(1).max(MAX_TIMEOUT_MS).default(30_000),
  expect: z.array(stepCheck).min(1).max(20),
});

/** A step id and the dot path into its output, as written in `{ "$from": "id.path" }`. */
export function parseReference(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { $from } = value as { $from?: unknown };
  return Object.keys(value).length === 1 && typeof $from === "string" ? $from : undefined;
}

/** Every reference in `value`. The caller bounds the nesting depth. */
function references(value: unknown): string[] {
  const reference = parseReference(value);
  if (reference !== undefined) return [reference];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(references);
}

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
    const earlier: string[] = [];
    for (const { id, args } of scenario.steps) {
      for (const reference of references(args)) {
        if (!earlier.some((s) => reference === s || reference.startsWith(`${s}.`))) {
          issue(`step "${id}" refers to "${reference}", which is not an earlier step`);
        }
      }
      earlier.push(id);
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
