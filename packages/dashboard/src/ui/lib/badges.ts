import type { Run, StoredRunStatus } from "@tracecage/core";

export type BadgeTone = "success" | "error" | "warn" | "running";

const ERROR_CLASS_LABELS: Record<string, string> = {
  transport: "transport",
  json_rpc: "JSON-RPC",
  tool: "tool",
  container: "container",
};

export function statusBadge(run: Pick<Run, "status" | "errorClass">): {
  label: string;
  tone: BadgeTone;
} {
  switch (run.status as StoredRunStatus) {
    case "success":
      return { label: "Success", tone: "success" };
    case "error": {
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
