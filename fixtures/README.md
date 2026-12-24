# TraceCage fixtures

Reference MCP servers and a sample scenario used by the QA smoke tests
(`packages/cli/test/qa/`) and for manual end-to-end runs. Everything here is
deterministic — no network, no models, no secrets.

## `mcp/` — reference MCP servers

Both servers expose the same three tools (see `mcp/tools.ts`):

| Tool | Behaviour |
| --- | --- |
| `echo({text})` | returns `text` verbatim |
| `fail_tool({reason?})` | returns a tool-level error (`isError: true`) |
| `slow_tool({ms?})` | sleeps `ms` (default 250) then responds |

Run them standalone (any MCP client can connect):

```bash
bun fixtures/mcp/stdio-server.ts                 # JSON-RPC over stdin/stdout
bun fixtures/mcp/http-server.ts --port 8787      # Streamable HTTP on :8787
```

`stdio-server.ts` keeps stdout protocol-clean (logs go to stderr).
`http-server.ts` runs in stateless mode; `--port 0` picks a free port and the
ready line is printed to stderr.

## `workspace/` — sample workspace

A tiny throwaway project agents can inspect or modify. The QA tests copy it to
a temp dir before each run and verify the host copy is untouched.

## `tracecage.yaml` — sample scenario

Exercises both servers in one run (stdio via `ref-stdio`, Streamable HTTP via
`ref-http`). Start the HTTP server first, then:

```bash
bun fixtures/mcp/http-server.ts --port 8787 &
tracecage run --config fixtures/tracecage.yaml
```

## Pointing a new adapter at these fixtures

Adapters only need to connect to the gateway endpoints they are given in
`configFiles(ctx)` — the gateway proxies `ref-stdio` / `ref-http` for them. To
test an adapter without Docker, run it on the host against these servers
directly: spawn `stdio-server.ts` for `command: bun`/`args: [...]` endpoints, or
point HTTP transports at the URL printed by `http-server.ts`.

## Writing a new adapter

The contributor walkthrough for adding an agent adapter — interface fields, Dockerfile
and auth-volume conventions, gateway config injection, skills/plugins mounts, and the
shared contract test suite — lives in [`docs/adapters.md`](../docs/adapters.md).

## Three trace outcomes

From the repository root, after installing dependencies and authenticating your
chosen agent as described in the main README, run one scenario at a time:

```bash
bun run tracecage run --config fixtures/outcomes/called.yaml --agents claude
bun run tracecage run --config fixtures/outcomes/tool-error.yaml --agents claude
bun run tracecage run --config fixtures/outcomes/no-call.yaml --agents claude
bun run tracecage dashboard
```

Each uses the workspace's dependency-free `ref-stdio` reference server. In the
run detail, inspect the gateway calls and workspace diff:

- **Called:** expect `tools/call` for `echo` with status `ok`, and a change to
  `src/hello.txt` in the disposable workspace copy. The host file is unchanged.
- **Tool error:** expect `tools/call` for `fail_tool` with status `error` and
  error class `tool`. A handled tool error does not necessarily fail the run.
- **No observed call:** discovery such as `initialize` and `tools/list` may be
  recorded without any `tools/call`; the run is `no_mcp_called` if the agent
  exits successfully. This says nothing about activity outside this gateway.

These prompts guide a real model, which may choose different actions or ignore
an instruction; the expected evidence is not guaranteed. The following
credential-free integration tests use a scripted agent instead, with no model
or external service. Docker and a local TraceCage base image are required:

```bash
# Pick a unique tag; build locally if the base image does not already exist.
docker build -t tracecage-outcomes-example:local docker/base
TRACECAGE_DOCKER_TESTS=1 TRACECAGE_FIXTURE_IMAGE=tracecage-outcomes-example:local \
  bun test packages/cli/test/outcomes.test.ts
# Remove only the image tag you created for this test when finished.
docker image rm tracecage-outcomes-example:local
```

The scripted tests exercise the real sandbox, reference server, gateway, and
SQLite trace sink, including the workspace diff and the unchanged host copy.
