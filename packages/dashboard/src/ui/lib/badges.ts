import type { Run, StoredRunStatus } from "@tracecage/core";

export type BadgeTone = "success" | "error" | "warn" | "running";

const ERROR_CLASS_LABELS: Record<string, string> = {
  transport: "transport",
  json_rpc: "JSON-RPC",
  tool: "tool",
  container: "container",
};

const QA_VERDICTS = /^QA verdict: (fail|inconclusive|execution_error) /;
const QA_BADGES: Record<string, { label: string; tone: BadgeTone }> = {
  fail: { label: "Failed", tone: "error" },
  inconclusive: { label: "Inconclusive", tone: "warn" },
  execution_error: { label: "Execution error", tone: "error" },
};

export function statusBadge(run: Pick<Run, "status" | "errorClass"> & { errorMessage?: unknown }): {
  label: string;
  tone: BadgeTone;
} {
  switch (run.status as StoredRunStatus) {
    case "success":
      return { label: "Success", tone: "success" };
    case "error": {
      const qa = QA_VERDICTS.exec(String(run.errorMessage ?? ""))?.[1];
      if (qa) return QA_BADGES[qa] as { label: string; tone: BadgeTone };
      const cls = run.errorClass ? ERROR_CLASS_LABELS[run.errorClass] : null;
      return { label: cls ? `Error · ${cls}` : "Error", tone: "error" };
    }
    case "no_mcp_called":
      return { label: "No MCP Called", tone: "warn" };
    case "running":
      return { label: "Running", tone: "running" };
    default:
      return { label: run.status, tone: "warn" };
  }
}
