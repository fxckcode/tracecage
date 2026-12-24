import type { Run, StoredRunStatus } from "@tracecage/core";

export interface RunQuery {
  agent?: string;
  status?: StoredRunStatus | "";
  search?: string;
}

/** Client-side filter, also applied to rows that arrive over SSE. */
export function filterRuns(runs: Run[], { agent, status, search }: RunQuery): Run[] {
  const needle = search?.trim().toLowerCase();
  return runs.filter(
    (run) =>
      (!agent || run.agent === agent) &&
      (!status || run.status === status) &&
      (!needle ||
        [run.id, run.scenarioName, run.agent].some((field) =>
          field.toLowerCase().includes(needle),
        )),
  );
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
