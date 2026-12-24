import type { StoredRunStatus, TraceStats } from "@tracecage/core";

export const ACTIVITY_ROWS = 12;

/** Drawn from the baseline up. */
export const ACTIVITY_ORDER: readonly StoredRunStatus[] = [
  "success",
  "no_mcp_called",
  "error",
  "running",
];

export interface ActivityDay {
  day: string;
  label: string;
  total: number;
  /** Dot rows per status; any non-zero count keeps at least one row. */
  rows: Record<StoredRunStatus, number>;
}

function dayKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Fills missing days and picks the smallest whole number of runs per dot row that fits. */
export function buildActivity(
  days: TraceStats["days"],
  length: number,
  now = new Date(),
): { days: ActivityDay[]; runsPerRow: number } {
  const known = new Map(days.map((d) => [d.day, d]));
  const range = Array.from({ length }, (_, i) => {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (length - 1 - i));
    const day = dayKey(date);
    const label = date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    const counts = known.get(day) ?? { running: 0, success: 0, error: 0, no_mcp_called: 0 };
    return { day, label, counts };
  });
  const height = (counts: Record<StoredRunStatus, number>, unit: number) =>
    ACTIVITY_ORDER.reduce((sum, status) => sum + Math.ceil(counts[status] / unit), 0);
  let runsPerRow = 1;
  while (range.some((d) => height(d.counts, runsPerRow) > ACTIVITY_ROWS)) runsPerRow++;
  return {
    runsPerRow,
    days: range.map(({ day, label, counts }) => ({
      day,
      label,
      total: ACTIVITY_ORDER.reduce((sum, status) => sum + counts[status], 0),
      rows: {
        running: Math.ceil(counts.running / runsPerRow),
        success: Math.ceil(counts.success / runsPerRow),
        error: Math.ceil(counts.error / runsPerRow),
        no_mcp_called: Math.ceil(counts.no_mcp_called / runsPerRow),
      },
    })),
  };
}
