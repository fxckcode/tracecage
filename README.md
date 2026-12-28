# TraceCage

![TraceCage — Local QA for MCP servers, skills and plugins](docs/assets/banner.svg)

**Local Docker QA lab for MCPs, skills, and plugins across CLI agents.**

[![npm](https://img.shields.io/npm/v/tracecage.svg)](https://www.npmjs.com/package/tracecage)
[![CI](https://github.com/fxckcode/tracecage/actions/workflows/ci.yml/badge.svg)](https://github.com/fxckcode/tracecage/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-121212.svg)](LICENSE)
[![tested with TraceCage](docs/assets/badge.svg)](docs/branding.md)

![TraceCage dashboard: a permission scenario fails, then passes, and agents are compared](docs/assets/demo.gif)

<sub>The permission runs are real sandbox runs against an example server; the agent comparison is sample data.</sub>

## Why

Agent CLIs call MCP tools, load skills and plugins, write files, and need credentials —
and most people point them at their real machine to find out what they do. TraceCage runs
each agent inside a locked-down Docker sandbox: the workspace is a disposable copy, auth
lives in an isolated named volume, egress can be allowlisted, and every MCP call is
proxied through a gateway that records it. Afterwards you get a live dashboard with each
call, its latency, its (redacted) payload, and the workspace diff — and you can run the
same scenario against several agents at once and compare them side by side.

## How it works

```mermaid
flowchart LR
    CLI["tracecage CLI"] --> A
    subgraph SB["Docker sandbox"]
        A["agent container<br/>ephemeral workspace copy<br/>isolated auth volume"]
        A --> GW["MCP gateway<br/>stdio wrapper / HTTP proxy"]
    end
    GW --> MCP["MCP servers"]
    GW --> DB[("SQLite trace store")]
    CLI --> DB
    DB --> API["Hono API + SSE"]
    API --> UI["React dashboard"]
```

Sandbox guarantees: no `docker.sock`, no host bind mounts (workspace is `docker cp`'d in
and diffed afterwards), `--cap-drop ALL`, runs as an unprivileged user, credentials never
leave the named volume. See [docs/architecture.md](docs/architecture.md) for the full
breakdown.

## Supported agents

| Agent | Auth (`tracecage auth <id>`) | MCP config file | Skills mount | Plugins mount | Status |
| --- | --- | --- | --- | --- | --- |
| Claude Code | `claude auth login` (OAuth, `~/.claude` volume) | JSON `mcpServers` (`--strict-mcp-config`) | `~/.claude/skills` | `/tracecage/agent/plugins` | ✅ tested |
| Codex | `codex login --device-auth` (`~/.codex` volume) | TOML `[mcp_servers.*]` | `~/.agents/skills` | `~/.agents/plugins` | ✅ tested |
| OpenCode | `opencode auth login` (`~/.local/share/opencode` volume) | JSON `mcp` (`local`/`remote`) | `~/.config/opencode/skills` | `~/.config/opencode/plugins` | ✅ tested |
| agy (Antigravity) | `agy login --no-browser` (`~/.gemini` volume) | JSON `mcpServers` | `~/.gemini/config/skills` | `/tracecage/agent/plugins` | ✅ verified with a real login |

"Tested" = scripted-model end-to-end tests that drive the real CLI through the gateway
over both stdio and Streamable HTTP (`TRACECAGE_DOCKER_TESTS=1`). agy can't be scripted
(it only talks to Google's backend); its generated config is checked in-container with
`agy mcp list`, and the sample scenario was run once with a real account.

## Quickstart

Prerequisites: [Bun](https://bun.sh) 1.3+ and a running Docker daemon.

```bash
bun add -g tracecage        # or: npm install -g tracecage

tracecage doctor            # sanity-check Bun + Docker
tracecage init              # scaffold tracecage.yaml and a workspace with an echo MCP server
tracecage auth claude       # log in once (writes to the auth volume)
tracecage run --config tracecage.yaml --agents claude
tracecage dashboard         # http://127.0.0.1:4319
```

The first use of an agent builds its Docker image from the Dockerfiles shipped in the
package, which takes a few minutes. Each release also publishes the agent images as
`ghcr.io/fxckcode/tracecage-{claude,codex,opencode,agy}:vX.Y.Z`; the CLI does not pull them.

## From source

```bash
git clone https://github.com/fxckcode/tracecage.git && cd tracecage
bun install
# Hangs behind a proxy that inspects TLS? bun install --cafile /path/to/your-ca.pem
bun run build               # builds the CLI and the dashboard bundle
bun run tracecage doctor
```

`bun run tracecage ...` from the repository root is the same CLI as the installed `tracecage`.

Then run a scenario. `fixtures/tracecage.yaml` exercises the bundled reference MCP
servers (`echo`, `fail_tool`, `slow_tool` over stdio + Streamable HTTP) — start the HTTP
fixture, then run one agent or a batch:

```bash
# On a Linux Docker engine add --host 0.0.0.0 (Docker Desktop needs no flag).
bun fixtures/mcp/http-server.ts --port 8787 &
bun run tracecage run --config fixtures/tracecage.yaml --agents claude
# or compare several agents side by side:
bun run tracecage run --config fixtures/tracecage.yaml --agents claude,codex --concurrency 2
```

Inspect the recorded workspace diff without starting Docker again. Copy the run id from the
run output or dashboard, then:

```bash
bun run tracecage diff <run-id>
```

Example after the fixture run:

```text
run 8f4f… (claude, fixture-smoke)
+1 added ~0 modified -0 deleted

result.txt
diff --git a/result.txt b/result.txt
new file mode 100644
--- /dev/null
+++ b/result.txt
@@ -0,0 +1 @@
+hello from tracecage
```

An empty diff exits successfully with `No files changed.`; an unknown run or a run whose
diff was never captured exits nonzero with an actionable error. Binary patch payloads are
omitted while their file paths remain listed.

> Running a real agent requires its credentials — `tracecage auth <id>` first. Without a
> login the run still exercises the full sandbox + gateway + storage pipeline and is
> recorded as an `error` run (you'll see the agent's own "not logged in" output).

![Runs list](docs/assets/dashboard-runs.png)
![MCP calls](docs/assets/dashboard-calls.png)
![Run detail](docs/assets/dashboard-run-detail.png)
![Batch comparison](docs/assets/dashboard-compare.png)

## Commands

| Command | What it does |
| --- | --- |
| `tracecage init [--force] [--path dir]` | Scaffold a sample `tracecage.yaml` |
| `tracecage auth <id>` | Agent login inside its isolated Docker volume |
| `tracecage run [--config f] [--agents a,b] [--concurrency n] [--unredacted]` | Run a scenario; `--agents` runs a comparison batch |
| `tracecage mcp` / `tracecage qa-json` | [Ask a CLI agent to check local changes](docs/qa-controllers.md) via scoped stdio tools or JSON |
| `tracecage qa --root <dir> --profile <name> [--input f]` | [Call a stdio MCP's tools directly](#direct-mcp-qa-no-agent) in an offline sandbox, no agent |
| `tracecage dashboard [--port] [--host]` | Local observability UI (runs, invocations, diffs, logs, batches) |
| `tracecage diff <run-id>` | Inspect a run's workspace changes |
| `tracecage remove <run-id> [--yes]` | Preview and remove one finished trace after explicit confirmation |
| `tracecage doctor` | Verify Bun + Docker prerequisites |

### Direct MCP QA (no agent)

Test the MCP server you are editing without registering it in any agent. Add
`tracecage.qa.yaml` to the project root:

```yaml
version: 1
profiles:
  default:
    target: { command: node, args: [server.mjs] } # local stdio; optional env: {KEY: value}
    include: [server.mjs, src, node_modules] # the only files copied into the sandbox
    # prepare: [node, build.mjs]             # build step, run inside the sandbox
    # image: my-mcp-deps                     # local image with dependencies (default tracecage/base)
    limits: { lifetime_seconds: 300, call_timeout_seconds: 30, max_calls: 100 }
```

```bash
echo '{"steps":[{"tool":"set","args":{"value":"x"}},{"tool":"get"}]}' |
  tracecage qa --root . --profile default --input -
```

The command prints the discovered tools and one result per step as redacted JSON, and records the
run for `tracecage dashboard`. All steps share one live target. Each session starts from a new
snapshot of the files on disk, committed or not. It exits 1 when the session or a call fails below
the tool level; a tool's own `isError` result is reported, not treated as a failure.

The sandbox has no network and never pulls images, so dependencies must be in `include` or in
`image` (which needs `node`, `sh`, `head` and `timeout`). Credential files, `.env*` and VCS
metadata are never copied, and links are rejected (including hard-linked `node_modules`: use an
image instead). Snapshots are limited to 10000 files, 5 MiB each and 50 MiB in total.

The session needs the `tracecage/base` image. The first `tracecage run` builds it; from a checkout,
`docker build -t tracecage/base docker/base` also does.

#### HTTP servers and identities

Give the target a `url` and `command` becomes its start command: it runs inside the sandbox, and
the session waits (up to `call_timeout_seconds`) until the port accepts connections. The URL must
be `http` on loopback, because the sandbox has no network.

```yaml
    target:
      command: node
      args: [server.mjs]
      url: http://127.0.0.1:3000/mcp   # streamable HTTP; add `transport: sse` for SSE
      headers: { X-Tenant: demo }
    identities:                        # up to 5; a stdio target takes `env` instead of `headers`
      admin: { headers: { Authorization: Bearer test-admin-token } }
      guest: { headers: { Authorization: Bearer test-guest-token } }
```

A step or a `tools` check picks one with `"as": "guest"`. Each identity is its own connection; for a
stdio target that is its own process, so they share files but not memory. Use throwaway test
tokens: `env` and `headers` values are masked in traces and reports.

Steps with assertions (negative checks, `tools/list` checks, values passed between steps and the
pass/fail verdict) are [QA scenarios](docs/qa-scenarios.md), run with `tracecage qa-json`.

From code, use `openQaSession` from `@tracecage/core` (`listTools`, `callTool`, `close`). See
[the security model](docs/security.md#direct-qa-sessions) for the boundary.

### Removing one trace

`tracecage remove <run-id>` first prints the run, its counts, batch membership and artifact
path, then asks you to type the run id before anything is deleted. Scripts can make the same
explicit decision with `--yes`. Unknown ids, runs still marked `running`, and source workspaces
inside their own artifact directory are refused.

The command removes only that run's SQLite rows and `$TRACECAGE_HOME/runs/<run-id>`. Other
batch members, agent auth volumes and the source workspace are preserved. If either step
fails, the partial failure is reported and rerunning the same command safely completes what
remains.

Limits: removal is local-only. It cannot undo remote side effects or delete data already sent
to a model, MCP server or telemetry collector, and it is ordinary deletion rather than a
secure-erasure guarantee (copies, backups or filesystem remnants may still exist).

## Docs

- [docs/architecture.md](docs/architecture.md) — components, sandbox guarantees, storage, SSE
- [docs/adapters.md](docs/adapters.md) — add a new agent adapter (contract-tested)
- [docs/branding.md](docs/branding.md) — logo, palette, badge usage
- [fixtures/README.md](fixtures/README.md) — reference MCP servers for QA and testing
- [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md)

## License

[MIT](LICENSE)
