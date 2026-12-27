# TraceCage architecture

TraceCage runs CLI coding agents inside locked-down Docker containers, routes all of
their MCP traffic through an explicit gateway it controls, and records everything to a
local SQLite trace store that the dashboard reads live.

## Packages map

| Package | Role |
| --- | --- |
| `packages/core` | Config schema (`tracecage.yaml`), `AgentAdapter` contract, sandbox engine (`runSandbox`/`createArgs`, diff parser, egress allowlist), `TraceSink` port (`FileTraceSink`, `SqliteTraceSink`, `CompositeTraceSink`), SQLite `TraceStore` + migrations, redaction rules, OTLP export, `resolveBundleMounts`. |
| `packages/gateway` | The in-container MCP gateway: `planGateway` (endpoints + injection plan), `buildGatewayBundle` (single-file Node bundle), stdio wrapper and Streamable HTTP/SSE proxies, `Recorder` (JSONL event log), payload redaction/truncation. |
| `packages/cli` | `tracecage` commands: `init`, `auth`, `run` (single + `--agents` batches via `runBatch`), `dashboard`, `diff`, `remove`, `doctor`. `runAgent`/`ensureImage`/`authAgent` orchestrate sandbox runs. |
| `packages/dashboard` | Hono API server (`src/server`), SSE `EventHub`, shared API types, React + Vite UI (`src/ui`), seed script. |
| `fixtures/` | Deterministic reference MCP servers (`echo`, `fail_tool`, `slow_tool`) over stdio and Streamable HTTP, sample workspace, sample `tracecage.yaml`. |
| `docker/` | `base` image plus one Dockerfile per agent adapter. |

## Data flow

```mermaid
flowchart LR
    CLI["tracecage run"] --> Agent
    subgraph Sandbox["Docker sandbox (agent container)"]
        Agent["Agent CLI<br/>non-interactive, --cap-drop ALL"]
        Agent --> GW["Gateway bundle<br/>stdio wrapper / HTTP proxy"]
        Auth[("auth volume<br/>tracecage-auth-&lt;id&gt;")]
        Ws[("workspace volume<br/>(copied in, never bound)")]
    end
    GW --> MCP1["stdio MCP server"]
    GW --> MCP2["HTTP MCP server"]
    GW -->|mcp-events.jsonl| Out["/tracecage/out"]
    CLI --> Store[("SQLite trace store<br/>~/.tracecage/tracecage.db")]
    Out --> Store
    Store --> API["Hono API + SSE"]
    API --> UI["React dashboard"]
```

## Sandbox isolation

`runSandbox` never bind-mounts host paths: the workspace is `docker cp`'d into named
volumes (`tracecage-base-*` pristine copy, `tracecage-work-*` mutated copy), a differ
container compares them afterwards and emits a unified diff, so the host tree is provably
untouched. Auth state lives in a per-agent named volume (`tracecage-auth-<id>`) mounted at
the adapter's `authMountPath` — nothing else is mounted; no `docker.sock`; the agent runs
as `node` with `--cap-drop ALL` and `no-new-privileges`. Generated config files and the
gateway bundle are staged under `/tracecage/inject` and copied in. An optional egress
allowlist runs a tiny proxy container and points `HTTP(S)_PROXY` at it.

## Direct QA sessions

`openQaSession` (`packages/core/src/qa/session`) is the runtime behind `tracecage qa` and
implements the `QaDriver` port. The trusted host resolves a profile, snapshots its files and
starts one container. Over the attached stdin it sends the bundled driver
(`packages/gateway/src/qa-driver.ts`), then JSON lines. The driver runs an MCP SDK client against
the target through the gateway bridge and recorder, and streams each recorded call back, so the
host persists evidence as it happens.

## Gateway tracing and error classes

Every MCP server in `tracecage.yaml` becomes a gateway endpoint: stdio servers are
spawned through `gateway.mjs stdio`, HTTP/SSE servers are proxied. The gateway wraps the
agent command (`gateway.mjs exec`), records each JSON-RPC exchange to
`/tracecage/out/mcp-events.jsonl` (method, tool, args, response, latency), and classifies
failures: `transport` (connection/spawn failures), `json_rpc` (protocol errors, unknown
tools, invalid params), `tool` (the tool returned `isError`). Payloads pass through the
redaction rules engine before being written.

While the agent runs, the host copies `/tracecage/out` out of the container every second and
stores each complete new line once, so the dashboard shows a call shortly after its response.
A last copy after the container stops covers anything written since, including after a
timeout or a kill. No bind mount or Docker socket is involved.

## Storage

`packages/core/src/storage` owns the schema, versioned with `PRAGMA user_version` (migration 2 adds the
indexes for paging and aggregating a large history): `runs` (status, error class,
timestamps, `batch_id`), `mcp_invocations`, `run_events` (stdout/stderr/lifecycle),
`workspace_diffs` (counts + file statuses + unified patch). `TraceStore` exposes typed
queries plus `getChangesSince(cursor)`; `runs.updated_at` is strictly monotonic (computed
inside the write statement) so cross-process polling never misses a row. WAL mode +
`busy_timeout` allow concurrent writers (`tracecage run` and `dashboard` are separate
processes).

Single-trace removal is deliberately narrower than the store: `tracecage remove` accepts one
finished run id, previews it, requires exact confirmation, deletes `<home>/runs/<id>` first,
then deletes the run row and its child rows in one SQLite transaction. The run id must be a
direct child name, never a path, so traversal cannot turn artifact cleanup into deletion
outside the configured home. Artifact failures leave the database row in place; database
failures after artifact cleanup leave a retry whose file step is already complete. A recorded
source workspace inside the artifact directory is refused rather than risk deleting user input.
Auth volumes, source workspaces and sibling batch members are otherwise outside the deletion
input. The operation is local ordinary deletion, not remote cleanup or secure erasure.

## SSE live updates

The dashboard can't subscribe to in-process events — runs happen in another process — so
`EventHub` polls `getChangesSince` only while at least one `/api/events` client is
connected, seeding its cursor from the current max (`latestCursor`), so stored history is never replayed. It emits `run.updated`,
`invocation.created`, and `run_event.created` with monotonically increasing event ids and
a 15-second heartbeat.

`GET /api/runs` pages the history (`agent`, `status`, `scenario`, `batch`, `limit`, `offset`), searches
the run ID, scenario and agent with `q`, and returns the unpaginated total. `until` (epoch ms) leaves
out runs started later, which keeps the UI's later pages still while new runs arrive; only its first
page reloads on live updates. `GET /api/agents` returns the latest run of every agent and
`GET /api/totals` the whole-history counts shown in the sidebar.

Two more endpoints read across runs. `GET /api/invocations` searches every stored request (`method`,
`status`, `server`, `tool`, `q`, `limit`, `offset`) and returns the unpaginated total.
`GET /api/stats` aggregates runs, tools, servers and agents, optionally for the last `days`
calendar days. The UI asks again, at most once per second, when an SSE event arrives.

## Batch comparisons

`tracecage run --agents a,b` goes through `runBatch`: one `batch_id`, one run per agent
(concurrency-limited), each with its own workspace copy and adapter-specific
skills/plugins mounts (`resolveBundleMounts`). A failing member is recorded as
`error`/`container` and doesn't abort the batch. The API groups runs by `batch_id`
(`GET /api/batches`), and the UI renders a comparison matrix plus a side-by-side
invocation/diff inspector.

Batch and run summaries share one metrics contract: `protocolRequestCount` covers all
recorded MCP protocol requests, while `toolCallCount`, `failedToolCallCount`,
`avgToolLatencyMs` and `p95ToolLatencyMs` cover only `tools/call`. Tool-level `isError`
results are failed tool calls even when the agent process exits zero; transport and
JSON-RPC failures remain protocol errors. Discovery-only runs therefore show zero tool
calls and unavailable (`null`) tool latency rather than latency polluted by `initialize`
or `tools/list`.

An unavailable workspace diff is `null`, distinct from a stored diff with zero changed
files. `tracecage diff <run-id>` reads the same stored patch directly from TraceCage
home without Docker and elides binary patch payloads.

## A run, end to end

```mermaid
sequenceDiagram
    participant U as tracecage run
    participant D as Docker
    participant A as Agent container
    participant G as Gateway
    participant M as MCP servers
    participant S as SQLite
    participant W as Dashboard

    U->>D: build image (first run), create volumes
    U->>D: docker cp workspace -> seed container
    U->>D: create agent (cap-drop, named volumes only)
    U->>D: docker cp inject files + gateway bundle
    D->>A: start -a (no TTY)
    A->>G: MCP JSON-RPC (stdio / HTTP proxy)
    G->>M: forward upstream
    M-->>G: response
    G-->>A: response
    G->>G: append mcp-events.jsonl (redacted)
    U->>D: docker cp the log every second
    U->>S: new invocations
    S-->>W: SSE invocation.created
    A-->>D: exit code
    D->>D: differ container -> unified diff
    U->>S: run, invocations, events, diff (SqliteTraceSink)
    S-->>W: getChangesSince -> SSE run.updated
    W->>U: live dashboard
```
