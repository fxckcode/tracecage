import type { StoredInvocation, StoredWorkspaceDiff } from "@tracecage/core";
import { useState } from "react";
import { splitUnifiedDiff } from "./lib/diff.js";
import { formatMs, formatTimestamp, latencyBarWidth } from "./lib/state.js";

// Safari can drop native table semantics when mobile cards use display: block.
export const listRoles = {
  table: "table",
  group: "rowgroup",
  row: "row",
  header: "columnheader",
  cell: "cell",
} as const;

export function JsonBlock({ value }: { value: unknown }) {
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
}

function InvocationRow({ inv, maxLatency }: { inv: StoredInvocation; maxLatency: number }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="invocation">
      <button
        type="button"
        className="invocation-head"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={`dot ${inv.status === "ok" ? "dot-ok" : "dot-err"}`} />
        <span className="mono">{inv.serverName}</span>
        <span className="mono muted">{inv.method}</span>
        <span className="mono">{inv.toolName ?? "—"}</span>
        <span className="muted">{inv.transport}</span>
        <span className="latency">
          <span
            className="latency-bar"
            style={{ width: `${latencyBarWidth(inv.latencyMs, maxLatency)}%` }}
          />
          <span className="latency-label">{formatMs(inv.latencyMs)}</span>
        </span>
        {inv.status === "error" && (
          <span className="badge badge-error">{inv.errorClass ?? "error"}</span>
        )}
      </button>
      {open && (
        <div className="invocation-detail">
          <div className="kv">
            <span>time</span>
            <span>{formatTimestamp(inv.createdAt)}</span>
            <span>latency</span>
            <span>{formatMs(inv.latencyMs)}</span>
            {inv.errorClass && (
              <>
                <span>error class</span>
                <span>{inv.errorClass}</span>
                <span>error</span>
                <span>{inv.errorMessage}</span>
              </>
            )}
          </div>
          <h4>Args</h4>
          <JsonBlock value={inv.args} />
          <h4>Response</h4>
          <JsonBlock value={inv.response} />
        </div>
      )}
    </li>
  );
}

export function InvocationTimeline({ invocations }: { invocations: StoredInvocation[] }) {
  const max = Math.max(0, ...invocations.map((i) => i.latencyMs));
  if (invocations.length === 0) return <p className="empty">No MCP invocations recorded.</p>;
  return (
    <ul className="invocations">
      {invocations.map((inv) => (
        <InvocationRow key={inv.id} inv={inv} maxLatency={max} />
      ))}
    </ul>
  );
}

export function DiffView({ diff }: { diff: StoredWorkspaceDiff | null }) {
  if (!diff) return <p className="empty">No workspace diff recorded for this run.</p>;
  const sections = splitUnifiedDiff(diff.patch ?? "");
  return (
    <div>
      <p className="diff-counts">
        <span className="added">+{diff.filesAdded} added</span>{" "}
        <span className="modified">~{diff.filesModified} modified</span>{" "}
        <span className="deleted">-{diff.filesDeleted} deleted</span>
      </p>
      <ul className="file-list">
        {diff.files.map((f) => (
          <li key={f.path} className={`file-${f.status}`}>
            <span className="file-marker">
              {f.status === "added" ? "A" : f.status === "modified" ? "M" : "D"}
            </span>
            <span className="mono">{f.path}</span>
          </li>
        ))}
      </ul>
      {sections.map((s) => (
        <div key={s.path} className="patch">
          <div className="patch-head mono">{s.path}</div>
          <pre className="patch-body">
            {s.body.split("\n").map((line, i) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: diff lines are static per render
                key={i}
                className={
                  line.startsWith("+") && !line.startsWith("+++")
                    ? "line-add"
                    : line.startsWith("-") && !line.startsWith("---")
                      ? "line-del"
                      : "line-ctx"
                }
              >
                {line}
                {"\n"}
              </span>
            ))}
          </pre>
        </div>
      ))}
    </div>
  );
}
