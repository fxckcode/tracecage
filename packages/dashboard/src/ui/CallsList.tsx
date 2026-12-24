import { useState } from "react";
import { api } from "./api.js";
import { AgentTile, Segmented } from "./components.js";
import { callsHref, runHref, useLiveQuery } from "./hooks.js";
import { type UiState, formatMs, formatStarted } from "./lib/state.js";
import { payloadPreview } from "./lib/trace.js";

const PAGE_SIZE = 50;
const TOOL_CARDS = 6;

const METHODS = [
  { value: "tools/call", label: "tools/call" },
  { value: "tools/list", label: "tools/list" },
  { value: "initialize", label: "initialize" },
  { value: "", label: "All" },
] as const;
const RESULTS = [
  { value: "", label: "Any result" },
  { value: "ok", label: "OK" },
  { value: "error", label: "Error" },
] as const;

export function CallsList({
  server,
  tool,
  live,
}: {
  server?: string;
  tool?: string;
  live: UiState;
}) {
  const [method, setMethod] = useState<(typeof METHODS)[number]["value"]>("tools/call");
  const [status, setStatus] = useState<(typeof RESULTS)[number]["value"]>("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);

  // The server and tool live in the address, so a change there also returns to page one.
  const scope = JSON.stringify([server, tool]);
  const [shownScope, setShownScope] = useState(scope);
  if (scope !== shownScope) {
    setShownScope(scope);
    setPage(0);
  }

  const q = search.trim();
  const filters = { method, status, server, tool, q, limit: PAGE_SIZE, offset: page * PAGE_SIZE };
  const { data, error } = useLiveQuery(
    JSON.stringify(filters),
    () => api.searchInvocations(filters),
    live.invocations,
  );
  const { data: stats } = useLiveQuery("all", () => api.getStats(), live.invocations);

  const tools = (stats?.tools ?? []).filter((t) => !server || t.server === server);
  const cards = tools.slice(0, TOOL_CARDS);
  const isActive = (t: { server: string; tool: string }) => t.tool === tool && t.server === server;
  const filtered = Boolean(server || tool || status || q || method !== "tools/call");
  const total = data?.total ?? 0;
  const first = page * PAGE_SIZE;

  const pickTool = (t: { server: string; tool: string }) => {
    setMethod("tools/call");
    window.location.hash = isActive(t) ? callsHref({ server }) : callsHref(t);
  };

  return (
    <section aria-label="MCP calls" className="page">
      <div className="toolbar">
        <h1>MCP calls</h1>
        <input
          type="search"
          aria-label="Search calls"
          placeholder="Search tools and payloads"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(0);
          }}
        />
        <Segmented
          label="Method"
          value={method}
          options={METHODS}
          onChange={(value) => {
            setMethod(value);
            setPage(0);
            if (tool && value !== "tools/call") window.location.hash = callsHref({ server });
          }}
        />
        <Segmented
          label="Result"
          value={status}
          options={RESULTS}
          onChange={(value) => {
            setStatus(value);
            setPage(0);
          }}
        />
        <select
          aria-label="Server"
          value={server ?? ""}
          onChange={(e) => {
            window.location.hash = callsHref({ server: e.target.value });
          }}
        >
          <option value="">All servers</option>
          {/* Keeps a linked server selectable before the list loads. */}
          {[
            ...new Set([
              ...(stats?.servers ?? []).map((s) => s.server),
              ...(server ? [server] : []),
            ]),
          ]
            .sort()
            .map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
        </select>
        {filtered && (
          <button
            type="button"
            className="button button-quiet"
            onClick={() => {
              setMethod("tools/call");
              setStatus("");
              setSearch("");
              setPage(0);
              window.location.hash = callsHref();
            }}
          >
            Clear filters
          </button>
        )}
      </div>

      {cards.length > 0 && (
        <div className="tool-grid">
          {cards.map((t) => (
            <button
              key={`${t.server}/${t.tool}`}
              type="button"
              className="card tool-card"
              aria-pressed={isActive(t)}
              onClick={() => pickTool(t)}
            >
              <span className="tool-name">
                <strong className="mono ellipsis">{t.tool}</strong>
                <span className="mono muted ellipsis">{t.server}</span>
              </span>
              <span>
                <b>{t.calls}</b> {t.calls === 1 ? "call" : "calls"}
                {t.errors > 0 && (
                  <span className="error-text">
                    , {t.errors} {t.errors === 1 ? "error" : "errors"}
                  </span>
                )}
              </span>
              <span className="mono muted">
                avg {formatMs(t.avgLatencyMs)}, p95 {formatMs(t.p95LatencyMs)}
              </span>
            </button>
          ))}
        </div>
      )}
      {tools.length > TOOL_CARDS && (
        <p className="muted">
          Showing the {TOOL_CARDS} most used of {tools.length} tools. Search to find the others.
        </p>
      )}

      {error && (
        <div role="alert" className="notice notice-error">
          <strong>Calls could not be loaded</strong>
          <span className="mono">{error}</span>
        </div>
      )}

      {data && data.invocations.length === 0 ? (
        <div className="blank card">
          <h2>{filtered ? "No matching calls" : "No MCP calls yet"}</h2>
          {!filtered && (
            <p className="muted">Requests are stored when the run that made them finishes.</p>
          )}
        </div>
      ) : (
        data && (
          <div className="card table-wrap">
            <table className="calls-table">
              <thead>
                <tr>
                  <th>Result</th>
                  <th>Call</th>
                  <th className="wide-only">Server</th>
                  <th className="wide-only">Input</th>
                  <th className="wide-only">Output</th>
                  <th>Run</th>
                  <th className="wide-only">Started</th>
                  <th className="num">Latency</th>
                </tr>
              </thead>
              <tbody>
                {data.invocations.map((inv) => (
                  <tr key={inv.id}>
                    <td>
                      <span
                        className={`status status-${inv.status === "ok" ? "success" : "error"}`}
                      >
                        {inv.status === "ok" ? "OK" : `Error: ${inv.errorClass ?? "unknown"}`}
                      </span>
                    </td>
                    <td>
                      <a href={runHref(inv.runId, `inv-${inv.id}`)} className="mono row-link">
                        {inv.toolName ?? inv.method}
                      </a>
                    </td>
                    <td className="mono muted wide-only">{inv.serverName}</td>
                    <td className="mono payload wide-only">{payloadPreview(inv.args)}</td>
                    <td
                      className={`mono payload wide-only ${inv.status === "error" ? "error-text" : ""}`}
                    >
                      {inv.errorMessage ?? payloadPreview(inv.response)}
                    </td>
                    <td>
                      <span className="run-agent">
                        <AgentTile agent={inv.agent} />
                        {inv.scenarioName}
                      </span>
                    </td>
                    <td className="mono wide-only">
                      {formatStarted(inv.createdAt - inv.latencyMs)}
                    </td>
                    <td className="mono num">{formatMs(inv.latencyMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      )}

      {data && (total > PAGE_SIZE || page > 0) && (
        <div className="toolbar">
          <span className="mono muted">
            {Math.min(first + 1, total)}–{Math.min(first + PAGE_SIZE, total)} of {total}
          </span>
          <button
            type="button"
            className="button push"
            disabled={page === 0}
            onClick={() => setPage((p) => p - 1)}
          >
            Previous
          </button>
          <button
            type="button"
            className="button"
            disabled={first + PAGE_SIZE >= total}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
          </button>
        </div>
      )}
    </section>
  );
}
