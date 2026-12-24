import type { StoredRunStatus } from "@tracecage/core";
import type {
  BatchResponse,
  BatchesResponse,
  DiffResponse,
  InvocationsResponse,
  RunDetailResponse,
  RunEventsResponse,
  RunsResponse,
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
}

export const api = {
  listRuns: (filters: RunFilters = {}) => {
    const params = new URLSearchParams();
    if (filters.agent) params.set("agent", filters.agent);
    if (filters.status) params.set("status", filters.status);
    const qs = params.toString();
    return get<RunsResponse>(`/api/runs${qs ? `?${qs}` : ""}`);
  },
  getRun: (id: string) => get<RunDetailResponse>(`/api/runs/${id}`),
  listInvocations: (id: string) => get<InvocationsResponse>(`/api/runs/${id}/invocations`),
  listEvents: (id: string) => get<RunEventsResponse>(`/api/runs/${id}/events`),
  getDiff: (id: string) => get<DiffResponse>(`/api/runs/${id}/diff`),
  listBatches: () => get<BatchesResponse>("/api/batches"),
  getBatch: (id: string) => get<BatchResponse>(`/api/batches/${encodeURIComponent(id)}`),
};
