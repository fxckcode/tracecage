import type { Run, RunSummary } from "@tracecage/core";
import type { RunWithSummary } from "../../shared/api-types.js";

/**
 * Updates the rows of a page with what arrived over SSE. The server decides which runs a page
 * holds, so nothing is added, removed or reordered here.
 */
export function applyLiveRuns(
  rows: RunWithSummary[],
  runs: Run[],
  summaries: Record<string, RunSummary>,
): RunWithSummary[] {
  const live = new Map(runs.map((run) => [run.id, run]));
  return rows.map((row) => {
    const run = live.get(row.run.id);
    if (!run || run.updatedAt < row.run.updatedAt) return row;
    return { run, summary: summaries[run.id] ?? row.summary };
  });
}

/** The most recent run of each agent, in alphabetical order. */
export function latestRunByAgent(runs: Run[]): Run[] {
  const latest = new Map<string, Run>();
  for (const run of runs) {
    const current = latest.get(run.agent);
    const newer =
      !current ||
      run.startedAt > current.startedAt ||
      (run.id === current.id && run.updatedAt >= current.updatedAt);
    if (newer) latest.set(run.agent, run);
  }
  return [...latest.values()].sort((a, b) => a.agent.localeCompare(b.agent));
}

/** Run ids start with the agent name, so the tail is the part that tells them apart. */
export function shortId(id: string): string {
  return id.length > 12 ? id.slice(-6) : id;
}
