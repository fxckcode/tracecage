import { randomUUID } from "node:crypto";
import { z } from "zod";
import { REDACTED, type RedactionOptions, redact } from "../../redact.js";
import type { QaCallResult, QaDriver } from "../types.js";
import { type QaMetrics, runBenchmark, skippedBenchmark } from "./benchmark.js";
import {
  type Judgement,
  type QaEvidence,
  type QaVerdict,
  judgeEvidence,
  judgeResponse,
  judgeStableSchema,
  outputValue,
  select,
  tooDeep,
} from "./checks.js";
import { type QaScenario, type QaStep, parseReference, qaScenarioSchema } from "./schema.js";

const MAX_EVIDENCE_CHARS = 2048;
/** Most severe first: an observed failure is never hidden by a later error. */
const SEVERITY: QaVerdict[] = ["fail", "execution_error", "inconclusive", "pass"];

export interface QaCheckResult extends Judgement {
  /** `null` for scenario-level checks. */
  step: string | null;
  type: string;
}

/** The same JSON-serializable report for MCP and JSON callers. */
export interface QaResult {
  version: 1;
  scenario: string | null;
  traceId: string;
  /** Functional correctness only. */
  verdict: QaVerdict;
  /** Why nothing ran. */
  error?: string;
  checks: QaCheckResult[];
  /** Present only when the scenario asks for a benchmark. */
  metrics?: QaMetrics;
}

export interface EvaluateQaOptions {
  driver: QaDriver;
  traceId?: string;
  signal?: AbortSignal;
  /** Policy: when set, steps may only call these tools. */
  allowedTools?: string[];
  redaction?: Pick<RedactionOptions, "keys" | "patterns" | "secrets">;
  /** Target environment variables used by `no_env_leak` checks. */
  env?: Record<string, string | string[]>;
  /** Called once, after the steps. */
  collectEvidence?: () => Promise<QaEvidence>;
  /** Clock in milliseconds, used only for throughput. */
  now?: () => number;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Settle with `promise`, but never outlive the signal even if the driver ignores it. */
async function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  let stop = () => {};
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(new Error("cancelled"));
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** JSON text is redacted by key too, so parse it back into an object. */
function parsedJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    const parsed = JSON.parse(value);
    if (parsed === null || typeof parsed !== "object") return value;
    return tooDeep(parsed) ? REDACTED : parsed;
  } catch {
    return value;
  }
}

/**
 * Redact and bound one evidence value. `path` is where it was found: it is rebuilt around
 * the value so that a sensitive key anywhere along it, such as `credentials`, still masks it.
 */
function scrub(value: unknown, path: string[], options: EvaluateQaOptions): unknown {
  if (value === undefined || value === null) return null;
  const wrapped = path.reduceRight((child, key) => ({ [key]: child }), parsedJson(value));
  let node = redact(wrapped, { ...options.redaction, maxBytes: MAX_EVIDENCE_CHARS });
  for (const key of path) {
    if (node === null || typeof node !== "object" || !Object.hasOwn(node, key)) break;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

/** Replace each `$from` with what that earlier step returned; `missing` if it did not. */
function resolve(value: unknown, outputs: Map<string, unknown>, missing: string[]): unknown {
  const reference = parseReference(value);
  if (reference !== undefined) {
    // The longest id wins, so that an id holding a dot is still found.
    const id = [...outputs.keys()]
      .filter((s) => reference === s || reference.startsWith(`${s}.`))
      .sort((a, b) => b.length - a.length)[0];
    let found = id === undefined ? undefined : outputs.get(id);
    if (id !== undefined && reference !== id) {
      // Too deep to walk is as good as absent: never pass the whole output on instead.
      found = tooDeep(found) ? undefined : select(found, reference.slice(id.length + 1));
    }
    if (found === undefined) missing.push(reference);
    return found;
  }
  if (Array.isArray(value)) return value.map((v) => resolve(v, outputs, missing));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, resolve(v, outputs, missing)]),
  );
}

async function unsupportedTools(
  scenario: QaScenario,
  listed: string[],
  options: EvaluateQaOptions,
) {
  const discovered = new Set(listed);
  return scenario.steps
    .map((s) => s.tool)
    .filter((tool) => !discovered.has(tool) || options.allowedTools?.includes(tool) === false);
}

/**
 * Evaluate a declarative scenario against a target. Never throws for bad input or a broken
 * target: both are reported in the result.
 */
export async function evaluateQaScenario(
  input: unknown,
  options: EvaluateQaOptions,
): Promise<QaResult> {
  const { driver, signal } = options;
  const checks: QaCheckResult[] = [];
  const result: QaResult = {
    version: 1,
    scenario: null,
    traceId: options.traceId ?? randomUUID(),
    verdict: "execution_error",
    checks,
  };
  const rejected = (error: string): QaResult => ({
    ...result,
    error: scrub(error, ["error"], options) as string,
  });

  if (tooDeep(input)) return rejected("invalid scenario: nested too deeply");
  const parsed = qaScenarioSchema.safeParse(input);
  if (!parsed.success) return rejected(`invalid scenario: ${z.prettifyError(parsed.error)}`);
  const scenario = parsed.data;
  result.scenario = scenario.name;
  /** Tool names by identity; "" is the target as configured. */
  const tools = new Map<string, string[]>();
  try {
    const users = [
      ...scenario.steps.map((s) => s.as ?? ""),
      ...scenario.checks.flatMap((c) => (c.type === "tools" ? [c.as ?? ""] : [])),
    ];
    for (const identity of new Set(users)) {
      const listed = await abortable(
        options.driver.listTools(identity || undefined),
        options.signal,
      );
      tools.set(
        identity,
        listed.map((tool) => tool.name),
      );
    }
    // Listed for anyone is enough: a step may assert that another identity is refused it.
    const unsupported = await unsupportedTools(scenario, [...tools.values()].flat(), options);
    if (unsupported.length > 0) return rejected(`unsupported tools: ${unsupported.join(", ")}`);
  } catch (error) {
    return rejected(`tool discovery failed: ${message(error)}`);
  }

  const add = (step: string | null, type: string, judgement: Judgement, path = [type]) => {
    const reason = judgement.reason;
    checks.push({
      step,
      type,
      verdict: judgement.verdict,
      expected: scrub(judgement.expected, path, options),
      actual: scrub(judgement.actual, path, options),
      ...(reason === undefined ? {} : { reason: scrub(reason, ["reason"], options) as string }),
    });
  };
  const unjudged = (verdict: QaVerdict, reason: string): Judgement => ({
    verdict,
    expected: null,
    actual: null,
    reason,
  });
  /** Set once the run can no longer be trusted; later steps are not executed. */
  let broken = false;
  const calls: { name: string }[] = [];

  const checkContext = { env: options.env, secrets: options.redaction?.secrets };
  const outputs = new Map<string, unknown>();
  const stepResponses = new Map<string, QaCallResult>();
  /** The arguments each step was sent, so that a benchmark repeats them. */
  const sent = new Map<string, Record<string, unknown>>();

  const invoke = async (step: QaStep): Promise<QaCallResult> => {
    // A step that expects a rejection has to be able to send what the schema forbids.
    const expectsError = step.expect.some((check) => check.type === "error");
    const response = await abortable(
      driver.callTool(step.tool, sent.get(step.id) ?? step.args, {
        signal,
        timeoutMs: step.timeoutMs,
        ...(step.as === undefined ? {} : { identity: step.as }),
        ...(expectsError ? { validate: false } : {}),
      }),
      signal,
    );
    signal?.throwIfAborted();
    if (response.errorKind === "json_rpc" && expectsError) {
      return {
        ...response,
        protocolError: undefined,
        content: [{ type: "text", text: response.protocolError }],
      };
    }
    return response;
  };

  /** The last response that failed below the tool level, still worth searching for leaks. */
  let failed: QaCallResult | undefined;
  /** Repeats of one step are not counted as calls, just as benchmark samples are not. */
  const call = async (step: QaStep, counted = true): Promise<QaCallResult | string> => {
    failed = undefined;
    if (signal?.aborted) return "cancelled";
    if (counted) calls.push({ name: step.tool });
    try {
      const response = await invoke(step);
      if (response.protocolError !== undefined) failed = response;
      return response.protocolError ?? response;
    } catch (error) {
      return signal?.aborted ? "cancelled" : message(error);
    }
  };

  for (const step of scenario.steps) {
    const unresolved: string[] = [];
    const args = resolve(step.args, outputs, unresolved) as Record<string, unknown>;
    sent.set(step.id, args);
    const skipped = unresolved.length > 0;
    const neededRepeats = step.expect.reduce(
      (max, check) => (check.type === "stable_schema" ? Math.max(max, check.repeats) : max),
      0,
    );
    const response = broken || skipped ? undefined : await call(step);
    const failures = response !== undefined && failed ? [failed] : [];
    if (response !== undefined && typeof response !== "string") {
      outputs.set(step.id, outputValue(response));
      stepResponses.set(step.id, response);
    }
    const repeats: QaCallResult[] = [];
    let repeatError: string | undefined;
    if (neededRepeats > 0 && response !== undefined && typeof response !== "string") {
      for (let i = 0; i < neededRepeats; i++) {
        const again = await call(step, false);
        if (typeof again === "string") {
          if (failed) failures.push(failed);
          repeatError = again;
          broken = true;
          break;
        }
        repeats.push(again);
      }
    }
    const expectsError = step.expect.some((check) => check.type === "error");
    for (const check of step.expect) {
      const path = "path" in check ? check.path?.split(".") : undefined;
      let judgement =
        response === undefined
          ? unjudged(
              "inconclusive",
              broken
                ? "not run after an execution error"
                : `no earlier output at "${unresolved.join('", "')}"`,
            )
          : typeof response === "string"
            ? unjudged("execution_error", response)
            : check.type === "stable_schema"
              ? repeats.length < check.repeats && repeatError !== undefined
                ? unjudged("execution_error", repeatError)
                : judgeStableSchema(check, response, repeats.slice(0, check.repeats), expectsError)
              : judgeResponse(check, response, expectsError, checkContext);
      // A leak counts wherever it showed up: a repeat call or an error payload included.
      if (check.type === "no_env_leak") {
        const leak = [...failures, ...repeats]
          .map((other) => judgeResponse(check, other, true, checkContext))
          .find((other) => other.verdict === "fail");
        if (leak) judgement = leak;
      }
      add(step.id, check.type, judgement, path);
    }
    if (typeof response === "string") broken = true;
  }

  if (scenario.checks.length > 0) {
    let evidence: QaEvidence = {};
    let failure: string | undefined;
    try {
      if (signal?.aborted) throw new Error("cancelled");
      if (options.collectEvidence) {
        evidence = await abortable(options.collectEvidence(), signal);
      }
    } catch (error) {
      failure = `evidence collection failed: ${message(error)}`;
    }
    if (!evidence.toolCalls && calls.length > 0) evidence = { ...evidence, toolCalls: calls };
    for (const check of scenario.checks) {
      const judgement = failure
        ? unjudged("execution_error", failure)
        : broken
          ? unjudged("inconclusive", "the steps did not complete")
          : judgeEvidence(check, {
              ...evidence,
              tools: check.type === "tools" ? tools.get(check.as ?? "") : undefined,
            });
      add(null, check.type, judgement);
    }
  }

  const { benchmark } = scenario;
  if (benchmark) {
    const step = scenario.steps.find((s) => s.id === benchmark.step) as QaStep;
    const expectsError = step.expect.some((check) => check.type === "error");
    const baselineResponse = stepResponses.get(step.id);
    const correct =
      !broken &&
      checks.every((c) => c.step !== step.id || c.verdict === "pass") &&
      !signal?.aborted;
    // Sampled last, so it cannot alter the evidence of the checks above.
    result.metrics = correct
      ? await runBenchmark(benchmark, {
          signal,
          now: options.now ?? (() => performance.now()),
          invoke: () => invoke(step),
          accept: (response) =>
            step.expect.every((check) =>
              check.type === "stable_schema"
                ? baselineResponse !== undefined &&
                  judgeStableSchema(check, baselineResponse, [response], expectsError).verdict ===
                    "pass"
                : judgeResponse(check, response, expectsError, checkContext).verdict === "pass",
            ),
        })
      : skippedBenchmark(benchmark, "inconclusive", "the step did not pass, so it was not timed");
  }

  const cancelled = result.metrics?.verdict === "execution_error";
  result.verdict =
    SEVERITY.find(
      (v) => (cancelled && v === "execution_error") || checks.some((c) => c.verdict === v),
    ) ?? "inconclusive";
  return result;
}
