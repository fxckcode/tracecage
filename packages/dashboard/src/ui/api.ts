import type { StoredRunStatus } from "@tracecage/core";
import type {
  AgentsResponse,
  BatchResponse,
  BatchesResponse,
  DiffResponse,
  InvocationSearchResponse,
  InvocationsResponse,
  RunDetailResponse,
  RunEventsResponse,
  RunsResponse,
  StatsResponse,
  TotalsResponse,
} from "../shared/api-types.js";

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `GET ${path} failed (${res.status})`);
  }
  return res.json() as Promise<T>;
}

export interface RunFilters {
  agent?: string;
  status?: StoredRunStatus | "";
  q?: string;
  until?: number;
  limit?: number;
  offset?: number;
}

export interface CallFilters {
  method?: string;
  status?: "ok" | "error" | "";
  server?: string;
  tool?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

/** Query string without the empty filters. */
function query(filters: object): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value) params.set(key, String(value));
  return params;
}

export const api = {
  listRuns: (filters: RunFilters) => get<RunsResponse>(`/api/runs?${query(filters)}`),
  listAgents: () => get<AgentsResponse>("/api/agents"),
  getTotals: () => get<TotalsResponse>("/api/totals"),
  getRun: (id: string) => get<RunDetailResponse>(`/api/runs/${id}`),
  listInvocations: (id: string) => get<InvocationsResponse>(`/api/runs/${id}/invocations`),
  listEvents: (id: string) => get<RunEventsResponse>(`/api/runs/${id}/events`),
  getDiff: (id: string) => get<DiffResponse>(`/api/runs/${id}/diff`),
  searchInvocations: (filters: CallFilters) =>
    get<InvocationSearchResponse>(`/api/invocations?${query(filters)}`),
  getStats: (days?: number) => get<StatsResponse>(`/api/stats${days ? `?days=${days}` : ""}`),
  listBatches: () => get<BatchesResponse>("/api/batches"),
  getBatch: (id: string) => get<BatchResponse>(`/api/batches/${encodeURIComponent(id)}`),
};
