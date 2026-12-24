import type { Run, RunSummary, StoredInvocation, StoredWorkspaceDiff } from "@tracecage/core";
import type {
  BatchEntry,
  BatchResponse,
  DiffCounts,
  DiffResponse,
  InvocationsResponse,
} from "../../shared/api-types.js";
import type { UiState } from "./state.js";
import { matchingCall } from "./trace.js";

export interface ComparisonApi {
  getBatch(id: string): Promise<BatchResponse>;
  listInvocations(runId: string): Promise<InvocationsResponse>;
  getDiff(runId: string): Promise<DiffResponse>;
}

export interface ResourceState<T> {
  data: T;
  loaded: boolean;
  error: string | null;
}

export interface InspectorSnapshot {
  invocations: ResourceState<StoredInvocation[]>;
  diff: ResourceState<StoredWorkspaceDiff | null>;
}

export interface BatchViewState {
  scenarioName: string;
  entries: BatchEntry[] | null;
  error: string | null;
  leftEntry: BatchEntry | undefined;
  rightEntry: BatchEntry | undefined;
  leftInspector: InspectorSnapshot | null;
  rightInspector: InspectorSnapshot | null;
}

export type PeerMatchState =
  | { kind: "loading" }
  | { kind: "error"; error: string }
  | { kind: "matched"; match: StoredInvocation }
  | { kind: "running" }
  | { kind: "missing" };

export interface PeerCallView {
  run: Run;
  state: PeerMatchState;
}

export interface SameCallViewState {
  peers: PeerCallView[];
  batchError: string | null;
}

const EMPTY_SUMMARY: RunSummary = {
  protocolRequestCount: 0,
  protocolErrorCount: 0,
  transportErrorCount: 0,
  jsonRpcErrorCount: 0,
  toolCallCount: 0,
  failedToolCallCount: 0,
  toolsInvoked: [],
  avgToolLatencyMs: null,
  p95ToolLatencyMs: null,
  durationMs: null,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function diffKey(diff: DiffCounts | null): string {
  return diff ? `${diff.filesAdded}:${diff.filesModified}:${diff.filesDeleted}` : "none";
}

function compareLaunchOrder(a: Run, b: Run): number {
  return a.startedAt - b.startedAt || a.id.localeCompare(b.id);
}

/** Merges server-loaded invocations with live SSE invocations, deduplicated by id. */
export function mergeInvocations(
  stored: StoredInvocation[],
  live: StoredInvocation[] | undefined,
): StoredInvocation[] {
  const seen = new Map(stored.map((item) => [item.id, item]));
  for (const item of live ?? []) seen.set(item.id, item);
  return [...seen.values()].sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
}

/**
 * Merges server batch entries with live `run.updated` events for the same batch,
 * adding newly started sequential members and keeping whichever run state is newer.
 */
export function mergeBatchEntries(
  batchId: string,
  serverEntries: BatchEntry[] | null,
  live: UiState,
): BatchEntry[] | null {
  if (serverEntries === null) return null;
  const byId = new Map<string, BatchEntry>(serverEntries.map((entry) => [entry.run.id, entry]));
  for (const liveRun of live.runs) {
    if (liveRun.batchId !== batchId) continue;
    const existing = byId.get(liveRun.id);
    const liveSummary = live.summaries[liveRun.id];
    if (!existing) {
      byId.set(liveRun.id, {
        run: liveRun,
        summary: liveSummary ?? EMPTY_SUMMARY,
        diff: null,
      });
    } else if (liveRun.updatedAt >= existing.run.updatedAt) {
      byId.set(liveRun.id, {
        ...existing,
        run: liveRun,
        summary: liveSummary ?? existing.summary,
      });
    }
  }
  return [...byId.values()].sort((a, b) => compareLaunchOrder(a.run, b.run));
}

function liveBatchSignature(batchId: string, live: UiState): string {
  return live.runs
    .filter((r) => r.batchId === batchId)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((r) => `${r.id}@${r.updatedAt}`)
    .join(",");
}

function hasUnseenLiveBatchUpdate(
  batchId: string,
  serverRuns: Run[] | null,
  live: UiState,
): boolean {
  const liveBatchRuns = live.runs.filter((r) => r.batchId === batchId);
  if (liveBatchRuns.length === 0) return false;
  if (serverRuns === null) return true;
  const byId = new Map(serverRuns.map((r) => [r.id, r]));
  return liveBatchRuns.some((liveRun) => {
    const existing = byId.get(liveRun.id);
    return !existing || liveRun.updatedAt > existing.updatedAt;
  });
}

interface InspectorCache {
  invocations: ResourceState<StoredInvocation[]>;
  diff: ResourceState<StoredWorkspaceDiff | null>;
  invSeq: number;
  diffSeq: number;
  lastInvTrigger: string | null;
  lastDiffTrigger: string | null;
}

function emptyInspectorCache(): InspectorCache {
  return {
    invocations: { data: [], loaded: false, error: null },
    diff: { data: null, loaded: false, error: null },
    invSeq: 0,
    diffSeq: 0,
    lastInvTrigger: null,
    lastDiffTrigger: null,
  };
}

/**
 * Coordinates live batch comparison fetching, inspector evidence refreshes,
 * stable run-ID selection, deduplication, reconnect reconciliation, and error states.
 */
export class BatchComparisonController {
  private scenarioName = "";
  private serverEntries: BatchEntry[] | null = null;
  private batchError: string | null = null;
  private pinnedLeftId: string | null = null;
  private pinnedRightId: string | null = null;
  private inspectors = new Map<string, InspectorCache>();

  private hasFetchedBatch = false;
  private lastBatchReconnects = -1;
  private lastBatchSignature = "";
  private batchSeq = 0;
  private latestLive: UiState | null = null;
  private inFlight = new Set<Promise<void>>();
  private disposed = false;

  constructor(
    private readonly batchId: string,
    private readonly client: ComparisonApi,
    private readonly onChange: () => void,
  ) {}

  sync(live: UiState): void {
    if (this.disposed) return;
    this.latestLive = live;

    const sig = liveBatchSignature(this.batchId, live);
    const reconnected = this.hasFetchedBatch && live.reconnects !== this.lastBatchReconnects;
    const liveChanged =
      this.hasFetchedBatch &&
      sig !== this.lastBatchSignature &&
      hasUnseenLiveBatchUpdate(this.batchId, this.serverEntries?.map((e) => e.run) ?? null, live);

    if (!this.hasFetchedBatch || reconnected || liveChanged) {
      this.hasFetchedBatch = true;
      this.lastBatchReconnects = live.reconnects;
      this.lastBatchSignature = sig;
      this.fetchBatch();
    } else if (sig !== this.lastBatchSignature) {
      this.lastBatchSignature = sig;
    }

    this.reconcileSelectionAndInspectors(live);
  }

  setLeft(runId: string, live: UiState): void {
    if (this.disposed) return;
    this.latestLive = live;
    const entries = mergeBatchEntries(this.batchId, this.serverEntries, live);
    const { leftId, rightId } = this.resolveSelection(entries);
    if (runId === rightId && leftId) {
      this.pinnedLeftId = runId;
      this.pinnedRightId = leftId;
    } else {
      this.pinnedLeftId = runId;
    }
    this.reconcileSelectionAndInspectors(live);
    this.onChange();
  }

  setRight(runId: string, live: UiState): void {
    if (this.disposed) return;
    this.latestLive = live;
    const entries = mergeBatchEntries(this.batchId, this.serverEntries, live);
    const { leftId, rightId } = this.resolveSelection(entries);
    if (runId === leftId && rightId) {
      this.pinnedRightId = runId;
      this.pinnedLeftId = rightId;
    } else {
      this.pinnedRightId = runId;
    }
    this.reconcileSelectionAndInspectors(live);
    this.onChange();
  }

  getSnapshot(live: UiState): BatchViewState {
    const entries = mergeBatchEntries(this.batchId, this.serverEntries, live);
    const { leftId, rightId } = this.resolveSelection(entries);
    const leftEntry = entries?.find((e) => e.run.id === leftId);
    const rightEntry = entries?.find((e) => e.run.id === rightId);
    return {
      scenarioName: this.scenarioName || entries?.[0]?.run.scenarioName || "",
      entries,
      error: this.batchError,
      leftEntry,
      rightEntry,
      leftInspector: leftEntry ? this.inspectorSnapshot(leftEntry.run.id, live) : null,
      rightInspector: rightEntry ? this.inspectorSnapshot(rightEntry.run.id, live) : null,
    };
  }

  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.all([...this.inFlight]);
    }
  }

  dispose(): void {
    this.disposed = true;
  }

  private track(promise: Promise<void>): void {
    this.inFlight.add(promise);
    void promise.finally(() => {
      this.inFlight.delete(promise);
    });
  }

  private resolveSelection(entries: BatchEntry[] | null): {
    leftId: string | null;
    rightId: string | null;
  } {
    if (!entries || entries.length === 0) return { leftId: null, rightId: null };
    const ids = new Set(entries.map((e) => e.run.id));
    const leftId =
      this.pinnedLeftId && ids.has(this.pinnedLeftId)
        ? this.pinnedLeftId
        : (entries[0]?.run.id ?? null);
    const rightId =
      this.pinnedRightId && ids.has(this.pinnedRightId) && this.pinnedRightId !== leftId
        ? this.pinnedRightId
        : (entries.find((e) => e.run.id !== leftId)?.run.id ?? null);
    return { leftId, rightId };
  }

  private reconcileSelectionAndInspectors(live: UiState): void {
    const entries = mergeBatchEntries(this.batchId, this.serverEntries, live);
    const { leftId, rightId } = this.resolveSelection(entries);
    if (leftId) this.pinnedLeftId = leftId;
    if (rightId) this.pinnedRightId = rightId;
    if (!entries) return;
    for (const id of [leftId, rightId]) {
      if (!id) continue;
      const entry = entries.find((e) => e.run.id === id);
      if (entry) this.syncInspector(entry, live);
    }
  }

  private fetchBatch(): void {
    const seq = ++this.batchSeq;
    const task = this.client
      .getBatch(this.batchId)
      .then((res) => {
        if (this.disposed || seq !== this.batchSeq) return;
        this.serverEntries = res.entries;
        this.scenarioName = res.scenarioName;
        this.batchError = null;
        if (this.latestLive) this.reconcileSelectionAndInspectors(this.latestLive);
        this.onChange();
      })
      .catch((error) => {
        if (this.disposed || seq !== this.batchSeq) return;
        this.batchError = errorMessage(error);
        this.onChange();
      });
    this.track(task);
  }

  private getOrCreateInspector(runId: string): InspectorCache {
    let cache = this.inspectors.get(runId);
    if (!cache) {
      cache = emptyInspectorCache();
      this.inspectors.set(runId, cache);
    }
    return cache;
  }

  private syncInspector(entry: BatchEntry, live: UiState): void {
    const runId = entry.run.id;
    const cache = this.getOrCreateInspector(runId);
    const invTrigger = `${runId}:${entry.run.updatedAt}:${live.reconnects}`;
    const diffTrigger = `${runId}:${entry.run.updatedAt}:${entry.run.finishedAt ?? ""}:${diffKey(entry.diff)}:${live.reconnects}`;

    if (cache.lastInvTrigger !== invTrigger) {
      cache.lastInvTrigger = invTrigger;
      const seq = ++cache.invSeq;
      const task = this.client
        .listInvocations(runId)
        .then((res) => {
          if (this.disposed || seq !== cache.invSeq) return;
          cache.invocations = { data: res.invocations, loaded: true, error: null };
          this.onChange();
        })
        .catch((error) => {
          if (this.disposed || seq !== cache.invSeq) return;
          cache.invocations = { ...cache.invocations, error: errorMessage(error) };
          this.onChange();
        });
      this.track(task);
    }

    if (cache.lastDiffTrigger !== diffTrigger) {
      cache.lastDiffTrigger = diffTrigger;
      const seq = ++cache.diffSeq;
      const task = this.client
        .getDiff(runId)
        .then((res) => {
          if (this.disposed || seq !== cache.diffSeq) return;
          cache.diff = { data: res.diff, loaded: true, error: null };
          this.onChange();
        })
        .catch((error) => {
          if (this.disposed || seq !== cache.diffSeq) return;
          cache.diff = { ...cache.diff, error: errorMessage(error) };
          this.onChange();
        });
      this.track(task);
    }
  }

  private inspectorSnapshot(runId: string, live: UiState): InspectorSnapshot {
    const cache = this.inspectors.get(runId) ?? emptyInspectorCache();
    return {
      invocations: {
        data: mergeInvocations(cache.invocations.data, live.invocations[runId]),
        loaded: cache.invocations.loaded,
        error: cache.invocations.error,
      },
      diff: cache.diff,
    };
  }
}

interface PeerCache {
  invocations: ResourceState<StoredInvocation[]>;
  seq: number;
  lastTrigger: string | null;
}

function emptyPeerCache(): PeerCache {
  return {
    invocations: { data: [], loaded: false, error: null },
    seq: 0,
    lastTrigger: null,
  };
}

/**
 * Coordinates live peer discovery, per-peer invocation refreshes, reconnect
 * reconciliation, deduplication, and explicit fetch-error reporting for SameCall.
 */
export class SameCallController {
  private serverRuns: Run[] | null = null;
  private batchError: string | null = null;
  private peers = new Map<string, PeerCache>();

  private hasFetchedBatch = false;
  private lastBatchReconnects = -1;
  private lastBatchSignature = "";
  private batchSeq = 0;
  private latestLive: UiState | null = null;
  private inFlight = new Set<Promise<void>>();
  private disposed = false;

  constructor(
    private readonly batchId: string,
    private readonly runId: string,
    private readonly inv: StoredInvocation,
    private readonly client: Pick<ComparisonApi, "getBatch" | "listInvocations">,
    private readonly onChange: () => void,
  ) {}

  sync(live: UiState): void {
    if (this.disposed || !this.batchId || this.inv.method !== "tools/call") return;
    this.latestLive = live;

    const sig = liveBatchSignature(this.batchId, live);
    const reconnected = this.hasFetchedBatch && live.reconnects !== this.lastBatchReconnects;
    const liveChanged =
      this.hasFetchedBatch &&
      sig !== this.lastBatchSignature &&
      hasUnseenLiveBatchUpdate(this.batchId, this.serverRuns, live);

    if (!this.hasFetchedBatch || reconnected || liveChanged) {
      this.hasFetchedBatch = true;
      this.lastBatchReconnects = live.reconnects;
      this.lastBatchSignature = sig;
      this.fetchBatch();
    } else if (sig !== this.lastBatchSignature) {
      this.lastBatchSignature = sig;
    }

    this.syncPeers(live);
  }

  getSnapshot(live: UiState, siblings: StoredInvocation[]): SameCallViewState {
    if (!this.batchId || this.inv.method !== "tools/call") {
      return { peers: [], batchError: null };
    }
    const peerRuns = this.mergedPeerRuns(live);
    const peers: PeerCallView[] = peerRuns.map((peerRun) => {
      const cache = this.peers.get(peerRun.id) ?? emptyPeerCache();
      if (cache.invocations.error) {
        return { run: peerRun, state: { kind: "error", error: cache.invocations.error } };
      }
      const merged = mergeInvocations(cache.invocations.data, live.invocations[peerRun.id]);
      const match = matchingCall(this.inv, siblings, merged);
      if (match) return { run: peerRun, state: { kind: "matched", match } };
      if (!cache.invocations.loaded) return { run: peerRun, state: { kind: "loading" } };
      if (peerRun.status === "running") return { run: peerRun, state: { kind: "running" } };
      return { run: peerRun, state: { kind: "missing" } };
    });
    return { peers, batchError: this.batchError };
  }

  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.all([...this.inFlight]);
    }
  }

  dispose(): void {
    this.disposed = true;
  }

  private track(promise: Promise<void>): void {
    this.inFlight.add(promise);
    void promise.finally(() => {
      this.inFlight.delete(promise);
    });
  }

  private mergedPeerRuns(live: UiState): Run[] {
    const byId = new Map<string, Run>();
    for (const run of this.serverRuns ?? []) {
      if (run.id !== this.runId) byId.set(run.id, run);
    }
    for (const liveRun of live.runs) {
      if (liveRun.batchId !== this.batchId || liveRun.id === this.runId) continue;
      const existing = byId.get(liveRun.id);
      if (!existing || liveRun.updatedAt >= existing.updatedAt) {
        byId.set(liveRun.id, liveRun);
      }
    }
    return [...byId.values()].sort(compareLaunchOrder);
  }

  private fetchBatch(): void {
    const seq = ++this.batchSeq;
    const task = this.client
      .getBatch(this.batchId)
      .then((res) => {
        if (this.disposed || seq !== this.batchSeq) return;
        this.serverRuns = res.entries.map((e) => e.run);
        this.batchError = null;
        if (this.latestLive) this.syncPeers(this.latestLive);
        this.onChange();
      })
      .catch((error) => {
        if (this.disposed || seq !== this.batchSeq) return;
        this.batchError = errorMessage(error);
        this.onChange();
      });
    this.track(task);
  }

  private syncPeers(live: UiState): void {
    for (const peer of this.mergedPeerRuns(live)) {
      let cache = this.peers.get(peer.id);
      if (!cache) {
        cache = emptyPeerCache();
        this.peers.set(peer.id, cache);
      }
      const trigger = `${peer.id}:${peer.updatedAt}:${live.reconnects}`;
      if (cache.lastTrigger === trigger) continue;
      cache.lastTrigger = trigger;
      const seq = ++cache.seq;
      const currentCache = cache;
      const task = this.client
        .listInvocations(peer.id)
        .then((res) => {
          if (this.disposed || seq !== currentCache.seq) return;
          currentCache.invocations = { data: res.invocations, loaded: true, error: null };
          this.onChange();
        })
        .catch((error) => {
          if (this.disposed || seq !== currentCache.seq) return;
          currentCache.invocations = { ...currentCache.invocations, error: errorMessage(error) };
          this.onChange();
        });
      this.track(task);
    }
  }
}
