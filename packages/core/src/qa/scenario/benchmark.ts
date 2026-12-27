import type { QaCallResult } from "../types.js";
import type { QaVerdict } from "./checks.js";
import type { QaBenchmark } from "./schema.js";

export interface QaBudgetResult {
  budget: keyof NonNullable<QaBenchmark["budgets"]>;
  limit: number;
  actual: number | null;
  verdict: QaVerdict;
}

/** Performance of one step. Kept apart from the functional verdict. */
export interface QaMetrics {
  step: string;
  /** Worst budget verdict, or `null` when no budget was requested. */
  verdict: QaVerdict | null;
  reason?: string;
  samples: number;
  warmup: number;
  concurrency: number;
  errors: number;
  errorRate: number | null;
  /** Percentiles of successful samples; `null` when there are too few of them. */
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  /** Successful samples per second of measured wall time. */
  throughputPerSecond: number | null;
  budgets: QaBudgetResult[];
}

/** Nearest rank, only when the tail above the percentile can hold at least one sample. */
function percentile(sorted: number[], p: number): number | null {
  if (sorted.length < Math.ceil(100 / (100 - p))) return null;
  return sorted[Math.ceil((p * sorted.length) / 100) - 1] ?? null;
}

async function repeat(times: number, concurrency: number, task: () => Promise<void>) {
  let started = 0;
  const worker = async () => {
    while (started < times) {
      started++;
      await task();
    }
  };
  await Promise.all(Array.from({ length: Math.min(times, concurrency) }, worker));
}

function emptyMetrics(spec: QaBenchmark): QaMetrics {
  const { step, samples, warmup, concurrency } = spec;
  return {
    step,
    verdict: null,
    samples,
    warmup,
    concurrency,
    errors: 0,
    errorRate: null,
    p50Ms: null,
    p95Ms: null,
    p99Ms: null,
    throughputPerSecond: null,
    budgets: [],
  };
}

export function skippedBenchmark(spec: QaBenchmark, verdict: QaVerdict, reason: string): QaMetrics {
  return { ...emptyMetrics(spec), verdict, reason };
}

export interface BenchmarkRun {
  /** One call to the benchmarked step. Rejects when the call could not complete. */
  invoke: () => Promise<QaCallResult>;
  /** Whether a response meets the step's checks. */
  accept: (response: QaCallResult) => boolean;
  signal?: AbortSignal;
  now: () => number;
}

export async function runBenchmark(spec: QaBenchmark, run: BenchmarkRun): Promise<QaMetrics> {
  const latencies: number[] = [];
  let errors = 0;
  const sample = async (measured: boolean) => {
    if (run.signal?.aborted) throw new Error("cancelled");
    let response: QaCallResult | undefined;
    try {
      response = await run.invoke();
    } catch {
      // A crashed or timed out call is a failed sample.
    }
    if (run.signal?.aborted) throw new Error("cancelled");
    if (!measured) return;
    if (response && !response.protocolError && run.accept(response)) {
      latencies.push(response.latencyMs);
    } else {
      errors++;
    }
  };

  let elapsedMs: number;
  try {
    await repeat(spec.warmup, spec.concurrency, () => sample(false));
    const start = run.now();
    await repeat(spec.samples, spec.concurrency, () => sample(true));
    elapsedMs = run.now() - start;
  } catch {
    return skippedBenchmark(spec, "execution_error", "cancelled");
  }

  latencies.sort((a, b) => a - b);
  const metrics: QaMetrics = {
    ...emptyMetrics(spec),
    errors,
    errorRate: errors / spec.samples,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    throughputPerSecond: elapsedMs > 0 ? (latencies.length * 1000) / elapsedMs : null,
  };

  for (const [budget, limit] of Object.entries(spec.budgets ?? {}) as [
    QaBudgetResult["budget"],
    number,
  ][]) {
    const actual =
      budget === "minThroughputPerSecond" ? metrics.throughputPerSecond : metrics[budget];
    const met =
      actual !== null && (budget === "minThroughputPerSecond" ? actual >= limit : actual <= limit);
    const verdict = actual === null ? "inconclusive" : met ? "pass" : "fail";
    metrics.budgets.push({ budget, limit, actual, verdict });
  }
  metrics.verdict =
    (["fail", "inconclusive", "pass"] as const).find((v) =>
      metrics.budgets.some((b) => b.verdict === v),
    ) ?? null;
  return metrics;
}
