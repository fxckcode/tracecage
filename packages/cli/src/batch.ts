import { randomUUID } from "node:crypto";
import { type AgentId, type RunRecord, type TraceCageConfig, adapterFor } from "@tracecage/core";
import { type RunOptions, type RunOutcome, defaultTraceSink, runAgent } from "./runner.js";

export interface BatchMember {
  agent: AgentId;
  /** Terminal run record (also persisted through the sink). */
  run: RunRecord;
  /** Present when the run executed; absent when it failed before/during the sandbox. */
  outcome?: RunOutcome;
  /** Error message when the agent could not run at all. */
  error?: string;
}

export interface BatchResult {
  batchId: string;
  members: BatchMember[];
}

export interface BatchOptions extends RunOptions {
  /** How many agents run at once; default 1 (sequential). */
  concurrency?: number;
}

/**
 * Runs one scenario against several agents under a shared batchId. A member
 * that throws (image build, unsupported skills/plugins, sandbox error) is
 * recorded as an `error`/`container` run and the batch continues.
 */
export async function runBatch(
  config: TraceCageConfig,
  agentIds: AgentId[],
  options: BatchOptions,
): Promise<BatchResult> {
  const batchId = randomUUID();
  const sink = options.sink ?? defaultTraceSink();
  const members: (BatchMember | undefined)[] = new Array(agentIds.length);

  const runOne = async (index: number) => {
    const agent = agentIds[index] as AgentId;
    const adapter = adapterFor(agent);
    let recorded: RunRecord | undefined;
    try {
      const outcome = await runAgent(config, adapter, {
        ...options,
        batchId,
        sink,
        onRun: (run) => {
          recorded = run;
        },
      });
      members[index] = { agent, run: outcome.run, outcome };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // The runner already persisted its own record; saving another would duplicate the agent.
      if (recorded) {
        members[index] = { agent, run: recorded, error: message };
        return;
      }
      const run: RunRecord = {
        id: `${agent}-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
        batchId,
        agent,
        scenarioName: config.name,
        prompt: config.prompt,
        status: "error",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        exitCode: 1,
        workspaceSrc: config.workspace,
        errorMessage: message,
      };
      try {
        sink.saveRun(run);
      } catch {
        // Persistence must not abort the batch either.
      }
      members[index] = { agent, run, error: message };
    }
  };

  const concurrency = Math.max(1, Math.min(options.concurrency ?? 1, agentIds.length));
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < agentIds.length) {
        const index = next++;
        await runOne(index);
      }
    }),
  );

  return { batchId, members: members as BatchMember[] };
}

/** Metrics for one batch member, used by the comparison table. */
export function memberMetrics(member: BatchMember) {
  const calls = (member.outcome?.invocations ?? []).filter((i) => i.method === "tools/call");
  const latencies = calls.map((i) => i.latencyMs).sort((a, b) => a - b);
  const avg = latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : null;
  const p95 = latencies.length ? (latencies[Math.ceil(0.95 * latencies.length) - 1] ?? null) : null;
  const tools = [...new Set(calls.map((i) => i.toolName).filter((t): t is string => !!t))];
  const diff = member.outcome?.diff;
  return {
    calls: calls.length,
    tools,
    avgLatencyMs: avg,
    p95LatencyMs: p95,
    filesAdded: diff?.filesAdded ?? 0,
    filesModified: diff?.filesModified ?? 0,
    filesDeleted: diff?.filesDeleted ?? 0,
  };
}

const fmtMs = (value: number | null) => (value === null ? "-" : `${value.toFixed(0)}ms`);

/** Prints the per-agent comparison table shown after a batch finishes. */
export function printComparison(result: BatchResult): void {
  const header = ["agent", "status", "calls", "tools", "avg", "p95", "diff"];
  const rows = result.members.map((member) => {
    const m = memberMetrics(member);
    const detail = member.error ? `${member.run.status} (${member.error})` : member.run.status;
    return [
      member.agent,
      detail,
      String(m.calls),
      m.tools.join(",") || "-",
      fmtMs(m.avgLatencyMs),
      fmtMs(m.p95LatencyMs),
      `+${m.filesAdded} ~${m.filesModified} -${m.filesDeleted}`,
    ];
  });
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => (row[i] as string).length)),
  );
  const line = (cells: string[]) =>
    cells
      .map((cell, i) => cell.padEnd(widths[i] as number))
      .join("  ")
      .trimEnd();
  console.log(`\n${line(header)}\n${line(widths.map((w) => "-".repeat(w)))}`);
  for (const row of rows) console.log(line(row));
  console.log(`\nCompare in the dashboard: #/batches/${result.batchId}`);
}
