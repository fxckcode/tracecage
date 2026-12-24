import type { Run, RunAnchor, RunSummary, StoredRunStatus } from "@tracecage/core";
import type { RunWithSummary } from "../../shared/api-types.js";

export interface RunQuery {
  agent?: string;
  status?: StoredRunStatus | "";
  search?: string;
}

export interface MergeRunPageInput {
  page: number;
  pageSize: number;
  serverRuns: readonly RunWithSummary[];
  serverTotal: number;
  liveRuns: readonly Run[];
  liveSummaries: Readonly<Record<string, RunSummary>>;
  query: RunQuery;
  anchor: RunAnchor | null;
}

export interface MergedRunPage {
  runs: Run[];
  summaries: Record<string, RunSummary>;
  total: number;
  /** Matching live runs strictly newer than the anchored page (when page > 0). */
  newerLiveCount: number;
}

/** Matches SQL `ORDER BY started_at DESC, id DESC`. */
export function compareRunsDesc(
  a: Pick<Run, "startedAt" | "id">,
  b: Pick<Run, "startedAt" | "id">,
): number {
  if (a.startedAt !== b.startedAt) return b.startedAt - a.startedAt;
  return b.id < a.id ? -1 : b.id > a.id ? 1 : 0;
}

export function matchesRunQuery(run: Run, { agent, status, search }: RunQuery): boolean {
  const needle = search?.trim().toLowerCase();
  return (
    (!agent || run.agent === agent) &&
    (!status || run.status === status) &&
    (!needle ||
      [run.id, run.scenarioName, run.agent].some((field) => field.toLowerCase().includes(needle)))
  );
}

/** Client-side filter, also applied to rows that arrive over SSE. */
export function filterRuns(runs: Run[], query: RunQuery): Run[] {
  return runs.filter((run) => matchesRunQuery(run, query));
}

/**
 * Merges a server-fetched page of runs with SSE updates:
 * - Page 0 accepts new matching live runs at the top and updates/drops existing rows.
 * - Later pages (page > 0) never shift: they only refresh runs already on that page in place
 *   and report how many newer live runs arrived above the page's snapshot anchor.
 */
export function mergeRunPage({
  page,
  pageSize,
  serverRuns,
  serverTotal,
  liveRuns,
  liveSummaries,
  query,
  anchor,
}: MergeRunPageInput): MergedRunPage {
  const summaries: Record<string, RunSummary> = Object.fromEntries(
    serverRuns.map((entry) => [entry.run.id, entry.summary]),
  );
  const liveById = new Map(liveRuns.map((r) => [r.id, r]));

  for (const entry of serverRuns) {
    const live = liveById.get(entry.run.id);
    const liveSummary = liveSummaries[entry.run.id];
    if (live && liveSummary && live.updatedAt >= entry.run.updatedAt) {
      summaries[entry.run.id] = liveSummary;
    }
  }

  if (page > 0) {
    const serverIds = new Set(serverRuns.map((entry) => entry.run.id));
    const runs = serverRuns.map((entry) => {
      const live = liveById.get(entry.run.id);
      return live && live.updatedAt >= entry.run.updatedAt ? live : entry.run;
    });
    let newerLiveCount = 0;
    for (const r of liveRuns) {
      if (serverIds.has(r.id)) continue;
      if (!matchesRunQuery(r, query)) continue;
      if (!anchor || compareRunsDesc(r, anchor) < 0) newerLiveCount += 1;
    }
    return { runs, summaries, total: serverTotal, newerLiveCount };
  }

  const merged = new Map(serverRuns.map((entry) => [entry.run.id, entry.run]));
  const oldestServerRun =
    serverRuns.length >= pageSize ? serverRuns[serverRuns.length - 1]?.run : undefined;
  let added = 0;
  let removed = 0;

  for (const r of liveRuns) {
    const existing = merged.get(r.id);
    if (existing) {
      if (r.updatedAt < existing.updatedAt) continue;
      if (matchesRunQuery(r, query)) {
        merged.set(r.id, r);
      } else {
        merged.delete(r.id);
        removed += 1;
      }
      continue;
    }
    if (!matchesRunQuery(r, query)) continue;
    if (oldestServerRun && compareRunsDesc(r, oldestServerRun) >= 0) continue;
    merged.set(r.id, r);
    const liveSummary = liveSummaries[r.id];
    if (liveSummary) summaries[r.id] = liveSummary;
    added += 1;
  }

  const runs = [...merged.values()].sort(compareRunsDesc).slice(0, pageSize);
  return {
    runs,
    summaries,
    total: Math.max(0, serverTotal + added - removed),
    newerLiveCount: 0,
  };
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
