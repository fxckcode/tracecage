import type { Run, StoredInvocation } from "@tracecage/core";

export type SpanKind = "run" | "server" | "initialize" | "list" | "call" | "other" | "diff";
export type TraceFilter = "all" | "calls" | "errors";
export type TraceGrouping = "server" | "time";

/** One row of the trace tree. Times are epoch milliseconds. */
export interface Span {
  id: string;
  kind: SpanKind;
  label: string;
  start: number;
  end: number;
  /** Null for the grouping rows, which have no measured latency of their own. */
  latencyMs: number | null;
  failed: boolean;
  invocation: StoredInvocation | null;
  children: Span[];
}

export interface FlatSpan {
  span: Span;
  depth: number;
}

export interface TraceStats {
  toolCalls: number;
  errors: number;
  /** Wall time with at least one MCP request in flight; overlapping requests count once. */
  mcpMs: number;
  p95ToolMs: number | null;
}

export const RUN_SPAN_ID = "run";
export const DIFF_SPAN_ID = "diff";

function kindOf(method: string): SpanKind {
  if (method === "tools/call") return "call";
  if (method === "tools/list") return "list";
  if (method === "initialize") return "initialize";
  return "other";
}

/** The gateway records an invocation when it finishes, so its start is derived. */
export function invocationStart(inv: Pick<StoredInvocation, "createdAt" | "latencyMs">): number {
  return inv.createdAt - inv.latencyMs;
}

function toSpan(inv: StoredInvocation): Span {
  const kind = kindOf(inv.method);
  return {
    id: `inv-${inv.id}`,
    kind,
    label: kind === "call" ? (inv.toolName ?? inv.method) : inv.method,
    start: invocationStart(inv),
    end: inv.createdAt,
    latencyMs: inv.latencyMs,
    failed: inv.status === "error",
    invocation: inv,
    children: [],
  };
}

const matches = (filter: TraceFilter) => (inv: StoredInvocation) =>
  filter === "all" || (filter === "calls" ? inv.method === "tools/call" : inv.status === "error");

/** Builds the run -> server -> request tree shown in the run detail. */
export function buildTrace(
  run: Pick<Run, "scenarioName" | "startedAt" | "finishedAt" | "status">,
  invocations: StoredInvocation[],
  options: { filter?: TraceFilter; groupBy?: TraceGrouping; now?: number } = {},
): Span {
  const { filter = "all", groupBy = "server", now = Date.now() } = options;
  const spans = invocations
    .filter(matches(filter))
    .map(toSpan)
    .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id, undefined, { numeric: true }));

  let children = spans;
  if (groupBy === "server") {
    const servers = new Map<string, Span[]>();
    for (const span of spans) {
      const name = span.invocation?.serverName ?? "";
      servers.set(name, [...(servers.get(name) ?? []), span]);
    }
    children = [...servers].map(([name, members]) => ({
      id: `server-${name}`,
      kind: "server",
      label: name,
      start: Math.min(...members.map((s) => s.start)),
      end: Math.max(...members.map((s) => s.end)),
      latencyMs: null,
      failed: false,
      invocation: null,
      children: members,
    }));
  }

  // The bounds come from every request, so filtering does not move the remaining bars.
  const start = Math.min(run.startedAt, ...invocations.map(invocationStart));
  const end = Math.max(run.finishedAt ?? now, ...invocations.map((i) => i.createdAt));
  return {
    id: RUN_SPAN_ID,
    kind: "run",
    label: run.scenarioName,
    start,
    end,
    latencyMs: null,
    failed: run.status === "error",
    invocation: null,
    children,
  };
}

/** Rows in display order, skipping the descendants of collapsed spans. */
export function flattenTrace(root: Span, collapsed: ReadonlySet<string> = new Set()): FlatSpan[] {
  const rows: FlatSpan[] = [];
  const visit = (span: Span, depth: number) => {
    rows.push({ span, depth });
    if (collapsed.has(span.id)) return;
    for (const child of span.children) visit(child, depth + 1);
  };
  visit(root, 0);
  return rows;
}

/** Position of a span inside the run, in percent. */
export function spanOffset(span: Span, root: Span): { left: number; width: number } {
  const total = root.end - root.start;
  if (total <= 0) return { left: 0, width: 100 };
  return {
    left: ((span.start - root.start) / total) * 100,
    width: ((span.end - span.start) / total) * 100,
  };
}

/** What to open first: the first failure, then the first tool call, then the run itself. */
export function defaultSpanId(invocations: StoredInvocation[]): string {
  const ordered = [...invocations].sort((a, b) => invocationStart(a) - invocationStart(b));
  const pick =
    ordered.find((i) => i.status === "error") ?? ordered.find((i) => i.method === "tools/call");
  return pick ? `inv-${pick.id}` : RUN_SPAN_ID;
}

export function traceStats(invocations: StoredInvocation[]): TraceStats {
  const tools = invocations.filter((i) => i.method === "tools/call");
  const latencies = tools.map((i) => i.latencyMs).sort((a, b) => a - b);
  let mcpMs = 0;
  let covered = Number.NEGATIVE_INFINITY;
  const ordered = [...invocations].sort((a, b) => invocationStart(a) - invocationStart(b));
  for (const inv of ordered) {
    mcpMs += Math.max(0, inv.createdAt - Math.max(covered, invocationStart(inv)));
    covered = Math.max(covered, inv.createdAt);
  }
  return {
    toolCalls: tools.length,
    errors: invocations.filter((i) => i.status === "error").length,
    mcpMs,
    p95ToolMs: latencies[Math.ceil(0.95 * latencies.length) - 1] ?? null,
  };
}

/** Flattens a payload into `path -> value` rows; empty containers keep their own row. */
export function payloadFields(value: unknown, path = ""): { path: string; value: string }[] {
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 0)
      return entries.flatMap(([key, v]) => payloadFields(v, path ? `${path}.${key}` : key));
    return [{ path: path || "value", value: Array.isArray(value) ? "[]" : "{}" }];
  }
  return [{ path: path || "value", value: String(value) }];
}

/** Tools offered in a tools/list response; null when the stored payload has another shape. */
export function listedTools(response: unknown): { name: string; description: string }[] | null {
  const tools = (response as { tools?: unknown } | null | undefined)?.tools;
  if (!Array.isArray(tools)) return null;
  return tools.flatMap((tool: { name?: unknown; description?: unknown } | null) =>
    typeof tool?.name === "string"
      ? [
          {
            name: tool.name,
            description: typeof tool.description === "string" ? tool.description : "",
          },
        ]
      : [],
  );
}

/** One-line summary for tables: a text result or single argument reads better without its key. */
export function payloadPreview(value: unknown, max = 160): string {
  if (value === null || value === undefined) return "—";
  let shown = value;
  const content = (value as { content?: { text?: unknown }[] }).content;
  if (Array.isArray(content) && typeof content[0]?.text === "string") shown = content[0].text;
  else if (typeof value === "object" && !Array.isArray(value)) {
    const values = Object.values(value);
    if (values.length === 1 && typeof values[0] !== "object") shown = values[0];
  }
  const text = typeof shown === "string" ? shown : JSON.stringify(shown);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** The peer's call to the same tool, paired by position when a tool is called repeatedly. */
export function matchingCall(
  inv: StoredInvocation,
  siblings: StoredInvocation[],
  peers: StoredInvocation[],
): StoredInvocation | null {
  const same = (list: StoredInvocation[]) =>
    list
      .filter(
        (i) =>
          i.method === "tools/call" &&
          i.serverName === inv.serverName &&
          i.toolName === inv.toolName,
      )
      .sort((a, b) => invocationStart(a) - invocationStart(b) || a.id - b.id);
  const position = same(siblings).findIndex((i) => i.id === inv.id);
  return same(peers)[position] ?? null;
}
