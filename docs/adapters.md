# Adding a new agent adapter

TraceCage runs agent CLIs inside a sandboxed Docker container. Each agent is described by
an `AgentAdapter` (`packages/core/src/adapter.ts`) — a small declarative object plus three
functions. This guide walks through adding one, using the claude adapter as the worked
example.

## The `AgentAdapter` interface

| Field | Type | Contract |
| --- | --- | --- |
| `id` | `AgentId` | Must be listed in `AGENT_IDS` (`packages/core/src/config.ts`). |
| `displayName` | `string` | Human-readable name for logs/UI. |
| `image` | `string` | `tracecage/<id>:<pinned-version>` — matches the image the Dockerfile builds. |
| `authVolume` | `string` | `tracecage-auth-<id>` — named volume holding login state across runs. |
| `authMountPath` | `string` | Absolute in-container path where the auth volume is mounted. |
| `dockerfile` | `string` | Directory under `docker/` containing the adapter's Dockerfile. |
| `cleanPaths` | `string[]?` | Absolute in-container paths wiped before each run (auth volume survives between runs; clear caches that must not). |
| `configFiles(ctx)` | `GeneratedFile[]` | Files written into the container before the run — this is where MCP gateway endpoints are injected. |
| `skillsMountPath` | `string?` | Where a `skills` bundle from tracecage.yaml is mounted, if the agent supports skills. |
| `pluginsMountPath` | `string?` | Where a `plugins` bundle is mounted, if supported. |
| `runCommand(prompt, ctx)` | `string[]` | Non-interactive run argv; the prompt travels as a single argv element. |
| `authCommand()` | `string[]` | Interactive login flow for `tracecage auth <id>`. |

The claude adapter (`packages/core/src/adapters/claude.ts`) is the canonical example —
read it alongside this table.

## Dockerfile conventions

```
docker/base/Dockerfile      shared base: node, bun, git, node user, /workspace + /tracecage dirs
docker/<id>/Dockerfile      your agent: FROM tracecage/base, ARG-pinned CLI version, USER node
```

Rules every image keeps:

- Start with `ARG BASE_IMAGE=tracecage/base` and `FROM ${BASE_IMAGE}` so Docker-gated e2e
  tests can build against a freshly built base tag without mutating canonical `tracecage/base`,
  and pin the CLI version via a build `ARG` (see `CLAUDE_CODE_VERSION` in
  `docker/claude/Dockerfile`).
- End as `USER node`; the sandbox runs unprivileged with `--cap-drop ALL` and
  `--security-opt no-new-privileges`.
- Pre-create the auth directory with node ownership so a fresh named volume inherits it
  (`RUN mkdir -p /home/node/.claude`).
- Set the env var that points the CLI's config dir at the mount
  (`ENV CLAUDE_CONFIG_DIR=/home/node/.claude`).
- Never require `docker.sock` — nothing inside the sandbox may reach the host.

## Isolated auth volume

`tracecage auth <id>` runs `authCommand()` in a container with **only** the adapter's
`tracecage-auth-<id>` volume mounted at `authMountPath`. Credentials and session state live
there — never the host home or keychain. `runAgent` mounts the same volume for runs, so
auth persists. If the agent writes caches/state into that directory that must reset per
run, list them in `cleanPaths` (wiped before every run).

## MCP gateway config injection

The agent never sees real MCP server commands. `runAgent` calls `planGateway(...)` and
passes `ctx.gatewayEndpoints` to your `configFiles(ctx)`: one entry per server —
`{ transport: "stdio", command, args }` for stdio (a wrapper around the in-container
gateway bundle) or `{ transport: "streamable_http" | "sse", url }` for remote (an HTTP
proxy on the gateway's internal port). Write them into whatever config format your CLI
reads — claude/agy emit `mcpServers` JSON, codex emits `[mcp_servers.<name>]` TOML tables,
opencode emits an `mcp` JSON object. The contract test asserts every endpoint name appears
in a generated file and that files parse (`json`/`toml`/`yaml` by extension) — and contain
no host paths.

Files are staged under `/tracecage/inject` and copied to their absolute in-container paths
before the command runs, so `path` values must be absolute POSIX paths outside the
workspace (the workspace diff would pick them up otherwise).

## Skills and plugins

If the agent supports skill/plugin directories, declare `skillsMountPath` /
`pluginsMountPath` (absolute in-container paths). `resolveBundleMounts(config, adapter,
configDir)` maps the single `skills`/`plugins` bundle lists in tracecage.yaml onto each
adapter's declared paths; `runAgent` copies them in. Omit the field if unsupported — the
runner raises a "does not support skills/plugins" error (recorded as an error run in
batch mode).

## Non-interactive runs and exit codes

`runCommand` must drive the CLI headlessly: permission/approval prompts bypassed (the
container *is* the sandbox), the prompt passed as a single argv element (a `--flag=prompt`
form is fine). No `-i`/`-t`/TTY-requiring flags — `docker start -a` provides no TTY.
Whatever exit code the CLI produces becomes the run's exit code; non-zero is recorded as
`error`/`container`.

## Registering the adapter

1. Add the id to `AGENT_IDS` in `packages/core/src/config.ts`.
2. Create `packages/core/src/adapters/<id>.ts` exporting `export const <id>Adapter: AgentAdapter`.
3. Add it to `ADAPTERS` in `packages/core/src/adapters/index.ts`.
4. Create `docker/<id>/Dockerfile`.

## Verifying with the contract suite and fixtures

The shared suite in `packages/core/tests/adapter-contract.ts` is already invoked for every
adapter in `packages/cli/test/adapter-contract.test.ts` — registering your adapter runs it
automatically:

```bash
bun test packages/cli/test/adapter-contract.test.ts
```

It checks naming conventions, absolute paths, config file parseability and endpoint
coverage, prompt passing, and — with an injected fake `docker` — that the sandbox keeps
its isolation (named volumes only, workspace copied not bound, gateway bundle injected,
events persisted to SQLite). For manual exercise without Docker, point the CLI at the
reference fixtures (`fixtures/README.md`): deterministic `echo` / `fail_tool` /
`slow_tool` servers over stdio and Streamable HTTP.

## Docker-gated e2e

`TRACECAGE_DOCKER_TESTS=1` enables the real end-to-end pass: fresh uniquely tagged `base`
and adapter images are built from the current checkout, the actual CLI driven by a scripted
fake model API calls `echo` over both transports through the gateway, and traces are verified
in SQLite (see `test/e2e-*.test.ts` and `test/e2e-scenario.ts` for the pattern — an adapter
decorator that points the model base URL at a local scripted server). Provide `liveScenario`
in the contract options to include your adapter; some CLIs can't be scripted (agy talks only
to its real backend — see `test/e2e-agy.test.ts` for the `agy mcp list` + in-container
gateway probe alternative, and [docs/adapters-verification.md](adapters-verification.md) for
the per-criterion status matrix).

## PR checklist

- [ ] `AGENT_IDS` + `ADAPTERS` entry, `docker/<id>/Dockerfile` (FROM tracecage/base, ARG-pinned, USER node)
- [ ] `authVolume`/`authMountPath`/`cleanPaths` follow the conventions; `tracecage auth <id>` works
- [ ] `configFiles` covers every `gatewayEndpoints` entry and contains no host paths
- [ ] `runCommand` is non-interactive, prompt as one argv element
- [ ] `bun run typecheck && bun run lint && bun test` green (contract suite passes for the new adapter)
- [ ] Docker e2e considered: `liveScenario` added, or documented why it can't be scripted
