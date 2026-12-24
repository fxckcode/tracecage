import type { Run, RunEvent, StoredInvocation, StoredWorkspaceDiff } from "@tracecage/core";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { SameCall } from "./SameCall.js";
import { DiffView, Segmented, SpanIcon, StatusText, Tabs } from "./components.js";
import { type UiState, formatMs, formatTimestamp } from "./lib/state.js";
import { type Span, invocationStart, listedTools, payloadFields } from "./lib/trace.js";

type PayloadFormat = "fields" | "json";

const ERROR_TITLES: Record<string, string> = {
  transport: "The server did not answer",
  json_rpc: "The server rejected the request",
  tool: "The tool returned an error",
};

function Card({
  title,
  extra,
  children,
}: { title: string; extra?: ReactNode; children: ReactNode }) {
  return (
    <section className="card">
      <header>
        <h3>{title}</h3>
        {extra}
      </header>
      {children}
    </section>
  );
}

function Rows({ rows }: { rows: { path: string; value: ReactNode }[] }) {
  return (
    <dl className="rows">
      {rows.map((row) => (
        <div key={row.path}>
          <dt>{row.path}</dt>
          <dd>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Payload({
  value,
  format,
  empty,
}: { value: unknown; format: PayloadFormat; empty: string }) {
  if (value === null || value === undefined) return <p className="card-note">{empty}</p>;
  if (format === "json") return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
  return <Rows rows={payloadFields(value)} />;
}

export function InvocationDetail({
  span,
  inv,
  run,
  siblings,
  live,
}: {
  span: Span;
  inv: StoredInvocation;
  run: Run;
  siblings: StoredInvocation[];
  live: UiState;
}) {
  const [tab, setTab] = useState<"io" | "attributes">("io");
  const [format, setFormat] = useState<PayloadFormat>("fields");
  const tools = inv.method === "tools/list" ? listedTools(inv.response) : null;
  const timesCalled = (name: string) =>
    siblings.filter((i) => i.serverName === inv.serverName && i.toolName === name).length;

  return (
    <>
      <header className="detail-head">
        <SpanIcon kind={span.kind} failed={span.failed} />
        <h2 className="ellipsis">{span.label}</h2>
        <span className={`status status-${inv.status === "ok" ? "success" : "error"}`}>
          {inv.status === "ok" ? "OK" : "Error"}
        </span>
        {span.label !== inv.method && <span className="tag">{inv.method}</span>}
        <span className="tag">{inv.serverName}</span>
        <span className="tag">{formatMs(inv.latencyMs)}</span>
      </header>
      <Tabs
        label="Request sections"
        value={tab}
        onChange={setTab}
        options={[
          { value: "io", label: "Input and output" },
          { value: "attributes", label: "Attributes" },
        ]}
      />
      {tab === "io" ? (
        <div className="detail-body" role="tabpanel" aria-label="Input and output">
          {inv.status === "error" && (
            <div className="notice notice-error">
              <strong>{ERROR_TITLES[inv.errorClass ?? ""] ?? "The request failed"}</strong>
              {inv.errorMessage && <span className="mono">{inv.errorMessage}</span>}
            </div>
          )}
          <Card
            title="Input"
            extra={
              <Segmented
                label="Payload format"
                value={format}
                onChange={setFormat}
                options={[
                  { value: "fields", label: "Fields" },
                  { value: "json", label: "JSON" },
                ]}
              />
            }
          >
            <Payload value={inv.args} format={format} empty="No arguments were sent." />
          </Card>
          <Card
            title="Output"
            extra={
              tools && <span className="muted">{tools.length} tools offered to the agent</span>
            }
          >
            {tools && tools.length > 0 && format === "fields" ? (
              <Rows
                rows={tools.map((tool) => {
                  const calls = timesCalled(tool.name);
                  return {
                    path: tool.name,
                    value: (
                      <>
                        {tool.description && <span className="block">{tool.description}</span>}
                        <span className="muted">
                          {calls === 0
                            ? "Not called in this run"
                            : calls === 1
                              ? "Called once in this run"
                              : `Called ${calls} times in this run`}
                        </span>
                      </>
                    ),
                  };
                })}
              />
            ) : (
              <Payload
                value={inv.response}
                format={format}
                empty="No response was stored for this request."
              />
            )}
          </Card>
          <SameCall inv={inv} run={run} siblings={siblings} live={live} />
        </div>
      ) : (
        <div className="detail-body" role="tabpanel" aria-label="Attributes">
          <Card title="Attributes">
            <Rows
              rows={[
                { path: "server", value: inv.serverName },
                { path: "transport", value: inv.transport },
                { path: "method", value: inv.method },
                { path: "tool", value: inv.toolName ?? "—" },
                { path: "status", value: inv.status },
                { path: "error class", value: inv.errorClass ?? "—" },
                { path: "started", value: formatTimestamp(invocationStart(inv)) },
                {
                  path: "offset in run",
                  value: formatMs(Math.max(0, invocationStart(inv) - run.startedAt)),
                },
                { path: "latency", value: formatMs(inv.latencyMs) },
                { path: "request id", value: inv.id },
              ]}
            />
          </Card>
        </div>
      )}
    </>
  );
}

export function ServerDetail({
  span,
  invocations,
}: { span: Span; invocations: StoredInvocation[] }) {
  const own = invocations.filter((i) => i.serverName === span.label);
  return (
    <>
      <header className="detail-head">
        <SpanIcon kind="server" failed={false} />
        <h2 className="ellipsis">{span.label}</h2>
        <span className="tag">{own[0]?.transport}</span>
      </header>
      <div className="detail-body">
        <Card title="Server">
          <Rows
            rows={[
              { path: "requests", value: own.length },
              { path: "tool calls", value: own.filter((i) => i.method === "tools/call").length },
              { path: "errors", value: own.filter((i) => i.status === "error").length },
              { path: "first request", value: formatTimestamp(span.start) },
              { path: "last response", value: formatTimestamp(span.end) },
            ]}
          />
        </Card>
      </div>
    </>
  );
}

type LogFilter = "all" | "stdout" | "stderr";

function Logs({ events }: { events: RunEvent[] }) {
  const [filter, setFilter] = useState<LogFilter>("all");
  const [following, setFollowing] = useState(true);
  const boxRef = useRef<HTMLDivElement>(null);
  const shown = events.filter((e) => filter === "all" || e.type === filter);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-scroll whenever the shown list changes
  useEffect(() => {
    if (following && boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
  }, [shown.length, following]);
  return (
    <>
      <div className="toolbar">
        <Segmented
          label="Log stream"
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: "All" },
            { value: "stdout", label: "stdout" },
            { value: "stderr", label: "stderr" },
          ]}
        />
        {!following && (
          <button type="button" className="button" onClick={() => setFollowing(true)}>
            Jump to latest
          </button>
        )}
      </div>
      <div
        className="logs"
        role="log"
        ref={boxRef}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region needs keyboard access
        tabIndex={0}
        onScroll={(e) => {
          const box = e.currentTarget;
          setFollowing(box.scrollHeight - box.scrollTop - box.clientHeight < 24);
        }}
      >
        {shown.length === 0 && <p className="empty">No log events.</p>}
        {shown.map((e) => (
          <div key={e.id} className={`log-line log-${e.type}`}>
            <span className="muted">{formatTimestamp(e.createdAt)}</span>
            <span className="log-type">{e.type}</span>
            <span>{e.message ?? (e.data !== null ? JSON.stringify(e.data) : "")}</span>
          </div>
        ))}
      </div>
    </>
  );
}

export type RunTab = "overview" | "diff" | "logs";

export function RunOverview({
  run,
  span,
  tab,
  onTab,
  invocations,
  events,
  diff,
  diffError,
}: {
  run: Run;
  span: Span;
  tab: RunTab;
  onTab: (tab: RunTab) => void;
  invocations: StoredInvocation[];
  events: RunEvent[];
  diff: StoredWorkspaceDiff | null;
  diffError?: string | null;
}) {
  const servers = [...new Set(invocations.map((i) => i.serverName))];
  return (
    <>
      <header className="detail-head">
        <SpanIcon kind="run" failed={false} />
        <h2 className="ellipsis">{run.scenarioName}</h2>
        <StatusText run={run} />
        <span className="tag">
          {run.agent}
          {run.agentVersion ? `@${run.agentVersion}` : ""}
        </span>
        <span className="tag">{formatMs(span.end - span.start)}</span>
      </header>
      <Tabs
        label="Run sections"
        value={tab}
        onChange={onTab}
        options={[
          { value: "overview", label: "Overview" },
          { value: "diff", label: "Diff" },
          { value: "logs", label: "Logs" },
        ]}
      />
      <div className="detail-body" role="tabpanel" aria-label={tab}>
        {tab === "diff" &&
          (diffError ? (
            <p role="alert" className="error-text">
              Workspace diff could not be loaded: {diffError}
            </p>
          ) : (
            <DiffView diff={diff} />
          ))}
        {tab === "logs" && <Logs events={events} />}
        {tab === "overview" && (
          <>
            {run.status === "error" && run.errorMessage && (
              <div className="notice notice-error">
                <strong>The run failed</strong>
                <span className="mono">{run.errorMessage}</span>
              </div>
            )}
            {run.status === "no_mcp_called" && (
              <div className="notice notice-warn">
                <strong>No MCP Called</strong>
                <span>
                  {servers.length > 0
                    ? "The agent reached the gateway, but it recorded no tools/call. This is not a transport error."
                    : "No request crossed the gateway. Activity outside it is not recorded."}
                </span>
              </div>
            )}
            {run.status === "running" && invocations.length === 0 && (
              <div className="notice">
                <strong>Waiting for MCP activity</strong>
                <span>Calls appear here as the agent gets each response.</span>
              </div>
            )}
            <Card title="Prompt">
              <p className="card-note prompt">{run.prompt}</p>
            </Card>
            {servers.length > 0 && (
              <Card title="MCP servers">
                <Rows
                  rows={servers.map((name) => {
                    const own = invocations.filter((i) => i.serverName === name);
                    const calls = own.filter((i) => i.method === "tools/call").length;
                    const errors = own.filter((i) => i.status === "error").length;
                    return {
                      path: name,
                      value: `${calls} tool ${calls === 1 ? "call" : "calls"}, ${errors} ${errors === 1 ? "error" : "errors"}`,
                    };
                  })}
                />
              </Card>
            )}
          </>
        )}
      </div>
    </>
  );
}
