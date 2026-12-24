import type { BatchEntry } from "../../shared/api-types.js";
import { statusBadge } from "./badges.js";
import { formatDuration, formatMs } from "./state.js";

export interface ComparisonCell {
  text: string;
  /** Subtle highlight for the best / worst value in a metric row. */
  tone?: "best" | "worst";
  /** Badge tone for the status row. */
  badge?: string;
}

export interface ComparisonRow {
  label: string;
  cells: ComparisonCell[];
}

function extremes(values: (number | null)[]): { best: number[]; worst: number[] } {
  const nums = values.filter((v): v is number => v !== null);
  if (nums.length < 2) return { best: [], worst: [] };
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  return {
    best: values.flatMap((v, i) => (v === min ? [i] : [])),
    worst: min === max ? [] : values.flatMap((v, i) => (v === max ? [i] : [])),
  };
}

function metricRow(label: string, values: (number | null)[]): ComparisonRow {
  const { best, worst } = extremes(values);
  return {
    label,
    cells: values.map((v, i) => ({
      text: formatMs(v),
      tone: best.includes(i) ? "best" : worst.includes(i) ? "worst" : undefined,
    })),
  };
}

/** Builds the comparison matrix rows for a batch (one column per agent, launch order). */
export function buildComparisonMatrix(entries: BatchEntry[]): ComparisonRow[] {
  const cols = [...entries].sort(
    (a, b) => a.run.startedAt - b.run.startedAt || a.run.id.localeCompare(b.run.id),
  );
  const diffText = (d: BatchEntry["diff"]) =>
    d ? `+${d.filesAdded} ~${d.filesModified} -${d.filesDeleted}` : "—";
  return [
    {
      label: "Status",
      cells: cols.map((e) => {
        const badge = statusBadge(e.run);
        return { text: badge.label, badge: badge.tone };
      }),
    },
    {
      label: "MCP requests",
      cells: cols.map((e) => ({ text: String(e.summary.protocolRequestCount) })),
    },
    {
      label: "Protocol errors",
      cells: cols.map((e) => ({ text: String(e.summary.protocolErrorCount) })),
    },
    {
      label: "Tool calls",
      cells: cols.map((e) => ({ text: String(e.summary.toolCallCount) })),
    },
    {
      label: "Failed tool calls",
      cells: cols.map((e) => ({ text: String(e.summary.failedToolCallCount) })),
    },
    {
      label: "Tools",
      cells: cols.map((e) => ({ text: e.summary.toolsInvoked.join(", ") || "—" })),
    },
    metricRow(
      "Avg tool latency",
      cols.map((e) => e.summary.avgToolLatencyMs),
    ),
    metricRow(
      "P95 tool latency",
      cols.map((e) => e.summary.p95ToolLatencyMs),
    ),
    {
      label: "Duration",
      cells: cols.map((e) => ({
        text: formatDuration(e.run.startedAt, e.run.finishedAt),
      })),
    },
    { label: "Diff", cells: cols.map((e) => ({ text: diffText(e.diff) })) },
    {
      label: "Exit code",
      cells: cols.map((e) => ({ text: e.run.exitCode === null ? "—" : String(e.run.exitCode) })),
    },
  ];
}
