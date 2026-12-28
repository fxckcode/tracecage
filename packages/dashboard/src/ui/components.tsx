import type { Run, StoredInvocation, StoredWorkspaceDiff } from "@tracecage/core";
import type { KeyboardEvent } from "react";
import { runHref } from "./hooks.js";
import { statusBadge } from "./lib/badges.js";
import { sanitizeBinaryPatchSection, splitUnifiedDiff } from "./lib/diff.js";
import { formatMs, latencyBarWidth } from "./lib/state.js";
import type { SpanKind } from "./lib/trace.js";

const ICONS = {
  runs: "M1.5 3.5h1M5 3.5h7.5M1.5 7h1M5 7h7.5M1.5 10.5h1M5 10.5h7.5",
  calls: "M5 3.500L1.500 7 5 10.500M9 3.500L12.500 7 9 10.500",
  compare: "M2 2.5h4v9H2zM8 2.5h4v9H8z",
  run: "M3.5 2l7 5-7 5z",
  server: "M2 2.5h10V6H2zM2 8h10v3.500H2z",
  initialize: "M2 4.5h9L8.500 2M12 9.500H3L5.500 12",
  list: "M2.5 3.500h9M2.5 7h9M2.5 10.500h5",
  call: "M5 3.500L1.500 7 5 10.500M9 3.500L12.500 7 9 10.500",
  other: "M3 7h8",
  diff: "M3 1.500h5l3 3v8H3zM7 5.500v4M5 7.500h4",
} as const;

export function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg
      viewBox="0 0 14 14"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

export function SpanIcon({ kind, failed }: { kind: SpanKind; failed: boolean }) {
  return (
    <span className={`span-icon ${failed && kind !== "run" ? "span-failed" : `span-${kind}`}`}>
      <Icon name={kind} />
    </span>
  );
}

const AGENT_CODES: Record<string, string> = {
  claude: "CC",
  codex: "CX",
  opencode: "OC",
  agy: "AG",
};

export function AgentTile({ agent }: { agent: string }) {
  const code = AGENT_CODES[agent];
  return (
    <span className={`agent-tile ${code ? `agent-${agent}` : ""}`} aria-hidden="true">
      {code ?? agent.slice(0, 2).toUpperCase()}
    </span>
  );
}

const SHORT_LABELS: Partial<Record<Run["status"], string>> = {
  error: "Error",
  no_mcp_called: "No call",
};

export function StatusText({
  run,
  short = false,
}: {
  run: Pick<Run, "status" | "errorClass"> & { errorMessage?: string | null };
  short?: boolean;
}) {
  const { label, tone } = statusBadge(run);
  return (
    <span className={`status status-${tone}`}>
      {(short &&
        (label.startsWith("Error") || run.status === "no_mcp_called") &&
        SHORT_LABELS[run.status]) ||
        label}
    </span>
  );
}

export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="segmented" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </fieldset>
  );
}

export function Tabs<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const index = options.findIndex((o) => o.value === value);
    const nextIndex = (index + step + options.length) % options.length;
    const next = options[nextIndex];
    if (!next) return;
    onChange(next.value);
    event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[nextIndex]?.focus();
  };
  return (
    <div className="tabs" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="tab"
          aria-selected={option.value === value}
          tabIndex={option.value === value ? 0 : -1}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** Compact request list; every row opens that request inside its run. */
export function InvocationList({ invocations }: { invocations: StoredInvocation[] }) {
  if (invocations.length === 0) return <p className="empty">No MCP requests recorded.</p>;
  const max = Math.max(...invocations.map((i) => i.latencyMs));
  return (
    <ul className="request-list">
      {invocations.map((inv) => (
        <li key={inv.id}>
          <a href={runHref(inv.runId, `inv-${inv.id}`)}>
            <span className={`status status-${inv.status === "ok" ? "success" : "error"}`}>
              {inv.status === "ok" ? "OK" : "Error"}
            </span>
            <span className="mono ellipsis">{inv.toolName ?? inv.method}</span>
            <span className="mono muted ellipsis">{inv.serverName}</span>
            <span className={inv.status === "ok" ? "meter" : "meter meter-error"}>
              <i style={{ width: `${latencyBarWidth(inv.latencyMs, max)}%` }} />
            </span>
            <span className="mono num">{formatMs(inv.latencyMs)}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}

function lineClass(line: string): string {
  if (line.startsWith("@@")) return "line-hunk";
  if (line.startsWith("+") && !line.startsWith("+++")) return "line-add";
  if (line.startsWith("-") && !line.startsWith("---")) return "line-del";
  return "line-ctx";
}

export function DiffView({ diff }: { diff: StoredWorkspaceDiff | null }) {
  if (!diff) return <p className="empty">No workspace diff recorded for this run.</p>;
  if (diff.files.length === 0) return <p className="empty">No files changed.</p>;
  const sections = splitUnifiedDiff(diff.patch ?? "");
  const patched = new Set(sections.map((s) => s.path));
  return (
    <div className="diff">
      <p className="mono">
        <span className="added">+{diff.filesAdded} added</span>{" "}
        <span className="modified">~{diff.filesModified} modified</span>{" "}
        <span className="deleted">-{diff.filesDeleted} deleted</span>
      </p>
      {sections.map((s) => (
        <details key={s.path} className="card" open>
          <summary className="mono">{s.path}</summary>
          <pre className="patch-body">
            {sanitizeBinaryPatchSection(s.body)
              .split("\n")
              .map((line, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: diff lines are static per render
                <span key={i} className={lineClass(line)}>
                  {line}
                  {"\n"}
                </span>
              ))}
          </pre>
        </details>
      ))}
      {/* Files whose patch is missing (binary or truncated) still have to be listed. */}
      {diff.files
        .filter((f) => !patched.has(f.path))
        .map((f) => (
          <p key={f.path} className="card diff-file mono">
            {f.path} <span className="muted">{f.status}, no text patch stored</span>
          </p>
        ))}
    </div>
  );
}
