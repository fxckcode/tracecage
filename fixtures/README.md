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
`ref-http`) and asks the agent to write the echoed text to `result.txt`, leaving a
workspace diff that `tracecage diff <run-id>` can inspect. Start the HTTP server first, then:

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
