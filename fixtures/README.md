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

## Skill and plugin discovery proof

`discovery/` contains deliberately tiny local bundles with two independent
markers:

- `TRACECAGE_*_DISCOVERED_49` lives in skill metadata. It is evidence that the
  CLI advertised the skill or plugin skill to the model in its catalog.
- `TRACECAGE_*_INVOKED_49` lives in the skill body. It is evidence only after
  the CLI loaded that body through a skill invocation or explicit expansion.

A copied directory is only installation evidence. These tests never treat a
mount as discovery or invocation.

| Bundle | Discovery marker | Invocation marker |
| --- | --- | --- |
| Shared skill | `TRACECAGE_SKILL_DISCOVERED_49` | `TRACECAGE_SKILL_INVOKED_49` |
| Plugin skill | `TRACECAGE_PLUGIN_DISCOVERED_49` | `TRACECAGE_PLUGIN_INVOKED_49` |

| Fixture | Format | Invocation spelling |
| --- | --- | --- |
| `discovery/skill` | Shared `SKILL.md` skill | Claude: `/tracecage-skill-proof-49`; Codex: `$tracecage-skill-proof-49`; OpenCode: the built-in `skill` tool named `tracecage-skill-proof-49` |
| `discovery/claude-plugin` | `.claude-plugin/plugin.json` plus `skills/proof/SKILL.md` | `/tracecage-plugin-proof-49:proof` or the Claude `Skill` tool with `tracecage-plugin-proof-49:proof` |
| `discovery/codex-plugin` | `.codex-plugin/plugin.json` plus `skills/proof/SKILL.md`, installed through Codex's local marketplace | `$tracecage-plugin-proof-49:tracecage-codex-plugin-proof-49` |
| `discovery/agy-plugin` | Antigravity root `plugin.json` plus `skills/`, validated by `agy plugin validate --strict` | Invocation unverified; see the limits below |

Formats are not portable merely because all of them contain `SKILL.md`. Claude
uses `.claude-plugin/plugin.json`, Codex uses `.codex-plugin/plugin.json` and
copies the installed skill into its plugin cache with a `plugin:skill` name,
Antigravity expects a root `plugin.json`, and OpenCode plugins are executable
JavaScript/TypeScript packages rather than manifest-and-skill bundles. Claude
also treats text after one slash command as that command's arguments, so the
two Claude invocation commands must be separate prompts or model-selected
`Skill` calls; they cannot be concatenated into one slash-command prompt.

Run the opt-in real-CLI proof with Docker:

```bash
TRACECAGE_DOCKER_TESTS=1 bun test packages/cli/test/discovery.test.ts
```

The test uses the real pinned CLI images, synthetic API keys, and scripted
model endpoints. It creates unique image aliases, auth volumes, containers, and
workspace copies for each run and removes only those test-owned resources. Each
agent runs once with the bundle and once without it on the same auth profile;
the second request must contain neither catalog entries nor invocation markers,
the seeded profile sentinel must survive, and the host workspace file must be
unchanged.

Current coverage and limits:

- **Claude Code:** skill and plugin discovery and invocation are verified.
- **Codex:** skill and plugin discovery and invocation are verified. Codex
  omits skill descriptions from the initial catalog by default, so catalog
  evidence is the qualified skill name/path rather than the description marker;
  the description and body still appear after explicit expansion.
- **OpenCode:** shared-skill discovery and invocation through its real `skill`
  tool are verified. OpenCode's executable plugin packages are a different,
  unsupported combination for this portable fixture, so no OpenCode plugin
  discovery or invocation is claimed.
- **agy:** `agy plugin validate --strict` passes for the native plugin fixture
  without credentials. agy cannot be pointed at the scripted model endpoint and
  authenticates only to its real backend, so skill/plugin discovery and model
  invocation are harnessed but unverified rather than claimed.
