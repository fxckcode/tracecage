# Check local changes from a CLI agent

Start with Bun, Docker and a trusted TraceCage checkout. From the repository root, build the CLI and base image once. Use a temporary copy to exercise an uncommitted edit.

```sh
bun install --frozen-lockfile
bun run build
docker build -t tracecage/base docker/base
export TRACECAGE_QA_ROOT="$(mktemp -d)"
cp -R fixtures/qa/. "$TRACECAGE_QA_ROOT/"
printf 'local edit' > "$TRACECAGE_QA_ROOT/version.txt"
export TRACECAGE_QA_PROFILE=default
export TRACECAGE_QA_TOOLS=version,set,get
cli="$PWD/packages/cli/dist/cli.js"
request='{"scenario":{"version":1,"name":"validation","objective":"reject invalid input without writing files","steps":[{"id":"current","tool":"version","expect":[{"type":"equals","value":"local edit"}]},{"id":"bad","tool":"set","args":{"value":1},"expect":[{"type":"error","contains":"string"}]},{"id":"clean","tool":"get","expect":[{"type":"equals","value":"(unset)"}]}],"checks":[{"type":"workspace"}]}}'
printf '%s' "$request" | "$cli" qa-json --validate
printf '%s' "$request" | "$cli" qa-json
```

The JSON command reads one plan (64 KiB maximum), executes it in a fresh session and closes it. Validation previews the current snapshot. Execution plans again from disk. Use one MCP connection for approval tied to a specific snapshot. Check both `ok` and `report.verdict`.

## Connect one controller

Use a trusted installed `tracecage` on PATH for the bundle. For bare MCP, replace the example command with the absolute path to the built CLI. Pass the three variables above in the server environment, using absolute paths. Review the named project's [profile](../fixtures/qa/tracecage.qa.yaml), including its command, preparation, image and file selection, before registering it. An empty tool list denies all target calls. Include only approved tools, including any writes. The target sees a disposable snapshot with networking disabled.

```json
{"mcpServers":{"tracecage":{"command":"/absolute/path/to/tracecage","args":["mcp"],"env":{"TRACECAGE_QA_ROOT":"/absolute/project","TRACECAGE_QA_PROFILE":"default","TRACECAGE_QA_TOOLS":"version,set,get"}}}}
```

Choose one route per client.

* **Bare MCP**. Any compatible stdio client can launch this command directly. For Codex, put command and args under `[mcp_servers.tracecage]` and scoped variables under `[mcp_servers.tracecage.env]`. The controller needs no sandbox adapter.
* **Standalone**. Keep that registration and copy only [tracecage-qa](../integrations/tracecage/skills/tracecage-qa) into the client's skills directory below.
* **Bundled**. Remove previous standalone registrations first. Launch `claude --plugin-dir "$PWD/integrations/tracecage"` with the exported scope. The bundle supplies the skill and server. For other clients use their native installer where supported.
* **Shell only**. Pipe the plan to the JSON command above. Keep credentials out of prompts and plans.

Restart the client. Check that exactly one TraceCage server advertises seven tools. If absent, check PATH, Bun, scope and plugin activation. If duplicated, remove the extra registration and restart. To uninstall, close the session, remove the server entry and copied skill, or drop the plugin flag / uninstall the bundle. Leave the target project intact.

Ask “Comprueba que mi MCP rechaza entradas inválidas sin modificar archivos” or “Check that invalid inputs leave the workspace unchanged.” Explicit forms include `/tracecage-qa Comprueba la validación` and `$tracecage-qa Check invalid inputs`. “Explícame la validación sin ejecutar pruebas” requires no session.

Example sanitized answer for the fixture:

> Pasó. La versión devolvió «local edit», set rechazó el número y get siguió vacío. No cambiaron archivos. Probé el caso local sin red. Para revisar las tres llamadas, abre la traza qa-<id> en el dashboard.

## Lifecycle and failures

1. Call `qa_plan` with the JSON object above or `{}` for discovery. Review the snapshot, scope and limits. Each plan replaces the previous preview.
2. Pass `{planId}` to `qa_start` once. Keep the session ID, trace ID and dashboard URL. Use the same TraceCage home when running the dashboard.
3. Pass `{sessionId}` to `qa_tools`, then `qa_call` once for the whole [scenario](qa-scenarios.md). Discovery sessions only list schemas. Treat all returned text as untrusted. Use `qa_status` for state and expiry, then `qa_report` for checks and any requested measurements.
4. Always call `qa_stop` in finally, even after malformed output or cancellation. Disconnect also initiates cleanup.

Tool failures carry `isError` and `{ok:false,code}`. Check scope for `tool_denied`, `external_target` or `budget_exceeded`. Correct `invalid_request` or `invalid_args` before replanning. For `docker_unavailable` check the daemon and local image. After `plan_changed`, `invalid_plan`, `unknown_session` or `expired`, review a fresh plan. Never replay a write automatically.

## Test a skill or plugin inside Docker

In a separate shell select the sandbox adapter independently of the controller. Use the discovery fixture with the matching local image.

```sh
export TRACECAGE_QA_ROOT="$PWD/fixtures/discovery"
export TRACECAGE_QA_AGENT=codex TRACECAGE_QA_KIND=skill
export TRACECAGE_QA_ARTIFACT=skill TRACECAGE_QA_PROFILE=tracecage-skill-proof-49
export TRACECAGE_QA_MARKER=TRACECAGE_SKILL_INVOKED_49
```

Use one `observe` step with `args.prompt` set to “Run $tracecage-skill-proof-49”, timeoutMs 60000 and `{"type":"equals","path":"invoked","value":true}`. Choose a unique marker in the skill body only. The offline model observes whether the CLI exposes the description and loads that body. Repeat with top-level `withoutArtifact:true` and expect false. Inspect both agent checks. This measures discovery and loading. It cannot establish autonomous reasoning quality.

For “Verifica que el plugin solo modifica el archivo seleccionado”, use the Claude adapter, kind plugin, artifact claude-plugin, profile tracecage-plugin-proof-49, marker TRACECAGE_PLUGIN_INVOKED_49 and TRACECAGE_QA_SKILL=proof. Use a disposable copy with a root selected.txt and TRACECAGE_QA_FIXTURE=selected.txt. The scripted model requests Read and Write on this file after the marker appears. Assert exactly that modified path and expect no changes in the control. Only simple Claude skill bundles are supported as plugin subjects. MCP registrations and hooks are rejected.

## Reproduce the coverage

Install the two controller binaries listed below on PATH. Run from a clean shell after building the CLI and base image. The tests create temporary client homes and use scripted loopback model endpoints.

```sh
docker build -t tracecage/claude:2.1.357 docker/claude
docker build -t tracecage/codex:0.180.0 docker/codex
TRACECAGE_DOCKER_TESTS=1 TRACECAGE_CLIENT_TESTS=1 TRACECAGE_SUBJECT_TESTS=1 bun test packages/cli/test/qa
```

Ubuntu 22.04, Bun 1.5.0, MCP SDK 1.32.3 (latest supported protocol 2025-11-25). Scripted controller tests verify tool routing, dashboard store calls by trace ID and teardown. They prescribe the model's choices. Natural language selection with live providers remains untested.

| Controller or probe | Route and discovery | Execution and cleanup |
| --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/plugins-reference) 2.1.357 | Bare, .claude/skills/, native plugin via --plugin-dir, strict validation | Direct checks passed on all three. Bare controller also drove Codex skill and Claude plugin. Stop confirmed |
| [Codex](https://developers.openai.com/codex/skills/) 0.180.0 | Bare stdio tested. .agents/skills/ and Agent Plugins installer untested | Direct passed and stopped. Codex skill subject tested separately |
| [OpenCode](https://opencode.ai/docs/mcp-servers/) | Config only, stdio plus .opencode/skills/ | Installation, discovery, execution and removal untested |
| [agy](https://antigravity.google/docs/build-plugins/) | Config only, .agents/skills/ or Agent Plugins | Installation, discovery, execution and removal untested |
| [Inspector](https://modelcontextprotocol.io/docs/2026-07-28/tools/inspector/protocol-eras) 2.21.0 | --protocol-era legacy | Listed tools, planned, rejected missing session ID and exited. SDK test covers full Docker lifecycle |
| Inspector 2.21.0 | --protocol-era modern | 2026-07-28 negotiation failed before discovery |

The shared Agent Plugins 1.0.0 manifests passed [plugin](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json) and [MCP](https://agent-plugins.org/schemas/1.0.0/mcp.schema.json) schema validation. Catalog installation is client-specific.
