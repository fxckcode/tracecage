# Adapter Verification Status (#5, #6, #10, #11)

Per-criterion verification matrix for the four built-in agent adapters (`claude`, `codex`,
`opencode`, `agy`) and the manual commands required to verify interactive logins with real
credentials.

## Automated Verification Summary

- **Offline (no Docker):** `bun test packages/cli/test/adapter-contract.test.ts packages/cli/test/runner.test.ts packages/core/test/adapters.test.ts`
  verifies static adapter contracts, isolated `authAgent` container flags, `buildAdapterImage`
  / `ensureImage` behavior, config injection, no host paths, and fake-Docker sandbox isolation.
- **Docker-gated (no credentials):** `TRACECAGE_DOCKER_TESTS=1 bun test packages/cli/test/e2e-claude.test.ts packages/cli/test/e2e-codex.test.ts packages/cli/test/e2e-opencode.test.ts packages/cli/test/e2e-agy.test.ts`
  builds fresh uniquely tagged `docker/base` + `docker/<id>` images from the current checkout
  (never reusing canonical `tracecage/*` tags and removing only the unique tags it creates),
  checks `<authCommand> --help`, routes stdio + Streamable HTTP MCP calls through the bundled
  gateway, and verifies SQLite persistence via `SqliteTraceSink`.

## Per-Criterion Status

| Issue | Adapter | Acceptance criterion | Status | Evidence / remaining gap |
| --- | --- | --- | --- | --- |
| #5 | `claude` | `tracecage auth claude` completes login in container and reuses isolated volume | **Unverified** | `authAgent` mount isolation (`runner.test.ts`), volume persistence (`sandbox.test.ts`), and `claude auth login --help` in fresh image (`e2e-claude.test.ts`) pass; live Anthropic OAuth login requires real credentials. |
| #5 | `claude` | `tracecage run` invokes stdio + Streamable HTTP MCP servers via gateway | **Verified** | Fresh-image `e2e-claude.test.ts` & `adapter-contract.test.ts` drive real `claude` CLI via scripted Anthropic API through stdio + Streamable HTTP gateway and persist `tools/call` rows in SQLite. |
| #5 | `claude` | Host `~/.claude/`, `~/.claude.json`, and OS keychain are never touched | **Verified** | Named volumes only, `--cap-drop ALL`, `--security-opt no-new-privileges`, no `docker.sock`, no host paths in generated config or Docker args (`adapter-contract.test.ts`, `runner.test.ts`, `sandbox.test.ts`). |
| #6 | `codex` | `tracecage auth codex` completes device-auth login and persists in isolated volume | **Unverified** | `authAgent` mount isolation (`runner.test.ts`), `cli_auth_credentials_store = "file"`, volume persistence (`sandbox.test.ts`), and `codex login --device-auth --help` in fresh image (`e2e-codex.test.ts`) pass; live OpenAI device-auth requires real credentials. |
| #6 | `codex` | `tracecage run` invokes stdio + Streamable HTTP MCP servers via gateway | **Verified** | Fresh-image `e2e-codex.test.ts` & `adapter-contract.test.ts` drive real `codex` CLI via scripted Responses API through stdio + Streamable HTTP gateway and persist `tools/call` rows in SQLite. |
| #6 | `codex` | Host `~/.codex/` and OS keychain are never touched | **Verified** | Named volumes only, `cli_auth_credentials_store = "file"`, no host mounts or host paths (`adapter-contract.test.ts`, `runner.test.ts`, `sandbox.test.ts`). |
| #10 | `opencode` | `tracecage auth opencode` authenticates in sandbox and persists in isolated volume | **Unverified** | `authAgent` mount isolation (`runner.test.ts`), volume persistence (`sandbox.test.ts`), and `opencode auth login --help` in fresh image (`e2e-opencode.test.ts`) pass; live provider login requires real credentials. Note: pinned to OpenCode V1 (`1.19.6`, `auth.json` under `/home/node/.local/share/opencode`). |
| #10 | `opencode` | `tracecage run` routes stdio + Streamable HTTP MCP calls via gateway | **Verified** | Fresh-image `e2e-opencode.test.ts` & `adapter-contract.test.ts` drive real `opencode` CLI via scripted Chat Completions API through stdio + Streamable HTTP gateway and persist `tools/call` rows in SQLite. |
| #10 | `opencode` | Host OpenCode config and database are never touched | **Verified** | Named volumes only, no host bind mounts or host paths (`adapter-contract.test.ts`, `runner.test.ts`, `sandbox.test.ts`). |
| #11 | `agy` | `tracecage auth agy` completes headless login and persists in isolated volume | **Unverified** | `authAgent` mount isolation (`runner.test.ts`), volume persistence (`sandbox.test.ts`), and `agy login --no-browser --help` in fresh image (`e2e-agy.test.ts`) pass; live Google OAuth login requires real credentials. |
| #11 | `agy` | `tracecage run` routes MCP invocations via gateway and records traces in SQLite | **Partially verified** | Fresh-image `e2e-agy.test.ts` runs `runAgent` with `SqliteTraceSink`, confirms `agy mcp list` loads both injected stdio + HTTP gateway endpoints from `/home/node/.gemini/config/mcp_config.json`, and executes both endpoints through the in-container gateway with `tools/call` rows persisted in SQLite. Live model-driven `agy --print` invocation requires real Google login and remains **unverified**. |
| #11 | `agy` | Host `~/.gemini/` and OS keychain are never touched | **Verified** | Named volumes only, no host bind mounts or host paths (`adapter-contract.test.ts`, `runner.test.ts`, `sandbox.test.ts`). |

## Manual Verification Commands (Owner)

Run these from the repository root after `bun install` and with Docker running.

### 1. Authenticate each agent inside its isolated volume

```bash
bun run tracecage auth claude     # Anthropic OAuth -> volume tracecage-auth-claude
bun run tracecage auth codex      # OpenAI device-auth -> volume tracecage-auth-codex
bun run tracecage auth opencode   # Provider login (V1) -> volume tracecage-auth-opencode
bun run tracecage auth agy        # Google headless login (--no-browser) -> volume tracecage-auth-agy
```

### 2. Verify session reuse and live MCP gateway routing

Start the reference HTTP MCP server in one terminal:

```bash
bun fixtures/mcp/http-server.ts --port 8787
```

Create a temporary `tracecage.verify.yaml` in the repo root (so `workspace: .` includes
`fixtures/mcp/stdio-server.ts` and the container reaches the host HTTP server via
`host.docker.internal`):

```yaml
version: 1
name: adapter-login-verify
agents: [claude, codex, opencode, agy]
workspace: .
prompt: "Call the echo tool on both ref-stdio and ref-http with the text 'hello from tracecage'"
timeout_seconds: 300
mcp_servers:
  - name: ref-stdio
    transport: stdio
    command: bun
    args: ["/workspace/fixtures/mcp/stdio-server.ts"]
  - name: ref-http
    transport: streamable_http
    url: http://host.docker.internal:8787/mcp
skills: []
plugins: []
```

Run each adapter twice (second run confirms session reuse from the named volume without
re-authenticating):

```bash
bun run tracecage run --config tracecage.verify.yaml --agents claude
bun run tracecage run --config tracecage.verify.yaml --agents codex
bun run tracecage run --config tracecage.verify.yaml --agents opencode
bun run tracecage run --config tracecage.verify.yaml --agents agy
```

### 3. Confirm SQLite traces and host isolation

```bash
bun run tracecage dashboard   # http://127.0.0.1:4319 — check tools/call for ref-stdio and ref-http
```

Confirm each run shows `status: success` with `echo` calls on both `ref-stdio` and `ref-http`,
and verify host `~/.claude`, `~/.claude.json`, `~/.codex`, `~/.config/opencode`,
`~/.local/share/opencode`, and `~/.gemini` were neither read nor modified.
