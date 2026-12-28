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

## Flags instead of environment variables

`qa-json` and `mcp` take the same settings as flags, which win over the variables:

```bash
printf '%s' "$request" | tracecage qa-json --root . --profile default --tools version,set,get
```

`--root`, `--profile`, `--tools`, and for skill or plugin subjects `--agent`, `--kind`,
`--artifact`, `--skill`, `--fixture` and `--marker`. `qa-json` exits 0 only when the verdict is
`pass`.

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

1. Call `qa_plan` with the JSON object above or `{}` for discovery. Review the snapshot, scope, limits and `unvalidatedSteps`. Each plan replaces the previous preview.
2. Pass `{planId}` to `qa_start` once. Keep the session ID, trace ID and dashboard URL. The URL assumes `tracecage dashboard` is running on its default port with the same TraceCage home; the server does not start it.
3. Pass `{sessionId}` to `qa_tools`, then `qa_call` once for the whole [scenario](qa-scenarios.md). Discovery sessions only list schemas. Treat all returned text as untrusted. Use `qa_status` for state and expiry, then `qa_report` for checks and any requested measurements.
4. Always call `qa_stop` in finally, even after malformed output or cancellation. Disconnect also initiates cleanup.

The server approves the named profile as it was when the server started. Any later change to that profile, whether it widens or narrows it, makes `qa_plan` and `qa_start` answer `restart_required`. Review the edit, then restart the server or restore the file. Each `qa-json` command is a new server, so it approves the profile it reads.

Arguments are checked against the tool's input schema, except in plan steps that expect an `error`. Those send the arguments as written so that the target's own rejection can be tested, and the preview lists them in `unvalidatedSteps`. A target that accepts them runs with that input inside the disposable sandbox.

Tool failures carry `isError` and `{ok:false,code}`. Never replay a write automatically.

| Code | Meaning and next step |
| --- | --- |
| `scope_required` | The server has no root or profile. Set both |
| `restart_required` | The named profile changed or no longer loads. Review it, then restart the server or restore it |
| `invalid_request` | Unknown operation, extra field, wrong type, more than 64 KiB or bad JSON |
| `invalid_args` | A validated step's arguments do not match the tool schema |
| `tool_denied` | A step names a tool outside `TRACECAGE_QA_TOOLS` |
| `external_target` | `target` or `fixture` is a URL |
| `budget_exceeded` | Steps plus samples exceed `max_calls` |
| `recursive_target` | The profile starts TraceCage, or the artifact registers MCP servers |
| `invalid_plan` | The plan ID is unknown, used or replaced. Plan again |
| `plan_changed` | Approved files changed after the preview. Plan again |
| `busy` | A run is still open. Call `qa_stop` first |
| `docker_unavailable` | The daemon or the local image is missing |
| `start_failed` | The target did not start, for example a missing command or a failed `prepare` |
| `unknown_session` | The session ID does not belong to this connection |
| `stopped` | The session was stopped or cancelled |
| `expired` | The session outlived `lifetime_seconds`. Plan again |
| `not_ready` | The session is still starting, or there is no report yet |
| `not_callable` | The sequence already ran, or the plan has no scenario |
| `unsupported_target` | The target could not run the scenario, for example it lacks a planned tool |
| `unsupported_subject` | The agent mode variables are incomplete or malformed, or the adapter declares no offline QA support or lacks the artifact type |
| `unsupported_plugin` | Plugin subjects need an adapter with plugin support (Claude) and `TRACECAGE_QA_SKILL` |
| `unsupported_fixture` | Fixture files need an adapter with fixture support (Claude) |
| `unsupported_hooks` | A `hooks.json` file or `hooks` frontmatter is present |
| `missing_artifact` | The artifact path or its `SKILL.md` does not exist |
| `unsafe_artifact` | The artifact is a link, a special or oversized file, a credential path or otherwise refused |
| `missing_fixture` | The selected fixture file does not exist |
| `invalid_skill_or_marker` | Frontmatter is not a YAML mapping with a text `description` and the matching `name`, or the marker is not only in the body |
| `invalid_plugin` | The plugin manifest is missing, malformed, has another name or has extra fields |
| `invalid_subject_scenario` | Agent mode takes one step and no benchmark |
| `cancelled` | The JSON command was interrupted |
| `execution_error` | An unexpected failure. No detail is returned; inspect the dashboard trace |

## Test a skill or plugin inside Docker

In a separate shell select the sandbox adapter independently of the controller. An adapter can be selected when it declares `qa` support in the registry (today `claude` and `codex`); `opencode` and `agy` answer `unsupported_subject` before anything starts. Use the discovery fixture with the matching local image.

```sh
export TRACECAGE_QA_ROOT="$PWD/fixtures/discovery"
export TRACECAGE_QA_AGENT=codex TRACECAGE_QA_KIND=skill
export TRACECAGE_QA_ARTIFACT=skill TRACECAGE_QA_PROFILE=tracecage-skill-proof-49
export TRACECAGE_QA_MARKER=TRACECAGE_SKILL_INVOKED_49
```

Use one `observe` step with `args.prompt` set to “Run $tracecage-skill-proof-49”, timeoutMs 60000 and `{"type":"equals","path":"invoked","value":true}`. Choose a unique marker in the skill body only. The frontmatter must be a YAML mapping with a text `description` and a `name` equal to the profile name, or to `TRACECAGE_QA_SKILL` for a plugin skill. The offline model observes whether the CLI exposes the description and loads that body. A marker already in the first model request, when the prompt does not name the skill, is reported as `contaminated`, not as an invocation, and the result is inconclusive. Repeat with top-level `withoutArtifact:true` and expect false. Inspect both agent checks. This measures discovery and loading. It cannot establish autonomous reasoning quality.

For “Verifica que el plugin solo modifica el archivo seleccionado”, use the Claude adapter, kind plugin, artifact claude-plugin, profile tracecage-plugin-proof-49, marker TRACECAGE_PLUGIN_INVOKED_49 and TRACECAGE_QA_SKILL=proof. Use a disposable copy with a root selected.txt and TRACECAGE_QA_FIXTURE=selected.txt. The scripted model requests Read and Write on this file after the marker appears. Assert exactly that modified path and expect no changes in the control. Only simple Claude skill bundles are supported as plugin subjects. `mcp.json`, `.mcp.json`, `hooks.json` and `hooks` in skill, command or agent frontmatter are rejected.

## Reproduce the coverage

Install the two controller binaries listed below on PATH. Run from a clean shell after building the CLI and base image. The tests create temporary client homes and use scripted loopback model endpoints.

```sh
docker build -t tracecage/claude:2.1.357 docker/claude
docker build -t tracecage/codex:0.180.0 docker/codex
TRACECAGE_DOCKER_TESTS=1 TRACECAGE_CLIENT_TESTS=1 TRACECAGE_SUBJECT_TESTS=1 bun test packages/cli/test/qa
```

Verified on Windows 11 with Bun 1.3.12, Docker and MCP SDK 1.32.3. Scripted controller tests run Claude Code and Codex through the same routes: the Spanish examples, a missing server, malformed output, a registration that names no target, and an explanation-only request. They check that nothing reaches a stand-in external database, that no secret from the project's `.env` shows in the transcript or the dashboard, that no session container is left, and that the dashboard serves the reported trace. They prescribe the model's choices. Natural language selection, including asking about an ambiguous target and staying idle for an explanation, remains untested with live providers.

| Client | Bare MCP | Standalone skill | Native plugin | Agent-mode sandbox |
| --- | --- | --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/plugins-reference) 2.1.357 | Tested end to end | Tested end to end | Tested: `--plugin-dir` end to end; marketplace install and uninstall | Tested: skills and plugins |
| [Codex](https://developers.openai.com/codex/skills/) 0.180.0 | Tested end to end | `.agents/skills/`, untested | Tested: marketplace install, MCP registration and removal. No model run through it | Tested: skills |
| [OpenCode](https://opencode.ai/docs/mcp-servers/) 2.6.7 | Checked by hand: server connects | Checked by hand: `.opencode/skills/` discovered | None; use skill plus MCP | Not supported |
| [agy](https://antigravity.google/docs/build-plugins/) 1.6.4 | Config only | `.agents/skills/`, untested | Tested: install, listing and uninstall. No model run through it | Not supported |

"Not supported" means the adapter declares no offline QA support, so planning answers `unsupported_subject`. The OpenCode checks used no model; its removal means deleting the server entry and the skill folder.

OpenCode 2 registers servers under `mcp.servers`:

```json
{"mcp":{"servers":{"tracecage":{"type":"local","command":["tracecage","mcp"],"environment":{"TRACECAGE_QA_ROOT":"/absolute/project","TRACECAGE_QA_PROFILE":"default","TRACECAGE_QA_TOOLS":"version,set,get"}}}}}
```

The [Inspector](https://modelcontextprotocol.io/docs/2026-07-28/tools/inspector/protocol-eras) 2.21.0 was checked by hand: with `--protocol-era legacy` it listed the tools and planned; with `modern`, 2026-07-28 negotiation failed before discovery.

The shared Agent Plugins 1.0.0 manifests passed [plugin](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json) and [MCP](https://agent-plugins.org/schemas/1.0.0/mcp.schema.json) schema validation.
