import type { StoredRunStatus } from "@tracecage/core";
import type {
  BatchResponse,
  BatchesResponse,
  DiffResponse,
  InvocationSearchResponse,
  InvocationsResponse,
  OverviewResponse,
  RunDetailResponse,
  RunEventsResponse,
  RunsResponse,
  StatsResponse,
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
  limit?: number;
  offset?: number;
  beforeStartedAt?: number;
  beforeId?: string;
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

export const api = {
  listRuns: (filters: RunFilters = {}) => {
    const params = new URLSearchParams();
    if (filters.agent) params.set("agent", filters.agent);
    if (filters.status) params.set("status", filters.status);
    if (filters.q) params.set("q", filters.q);
    if (filters.limit !== undefined) params.set("limit", String(filters.limit));
    if (filters.offset) params.set("offset", String(filters.offset));
    if (filters.beforeStartedAt !== undefined && filters.beforeId) {
      params.set("beforeStartedAt", String(filters.beforeStartedAt));
      params.set("beforeId", filters.beforeId);
    }
    const qs = params.toString();
    return get<RunsResponse>(`/api/runs${qs ? `?${qs}` : ""}`);
  },
  getOverview: () => get<OverviewResponse>("/api/overview"),
  getRun: (id: string) => get<RunDetailResponse>(`/api/runs/${id}`),
  listInvocations: (id: string) => get<InvocationsResponse>(`/api/runs/${id}/invocations`),
  listEvents: (id: string) => get<RunEventsResponse>(`/api/runs/${id}/events`),
  getDiff: (id: string) => get<DiffResponse>(`/api/runs/${id}/diff`),
  searchInvocations: (filters: CallFilters) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) if (value) params.set(key, String(value));
    return get<InvocationSearchResponse>(`/api/invocations?${params}`);
  },
  getStats: (days?: number) => get<StatsResponse>(`/api/stats${days ? `?days=${days}` : ""}`),
  listBatches: () => get<BatchesResponse>("/api/batches"),
  getBatch: (id: string) => get<BatchResponse>(`/api/batches/${encodeURIComponent(id)}`),
};
