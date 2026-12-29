# Security model

TraceCage runs untrusted MCP servers, skills and plugins next to an agent that holds a real
login. This page states what the sandbox protects and what it does not.

## Protected

| Asset | Mechanism |
| --- | --- |
| Host files | The workspace is copied into a volume. No host path is ever bind-mounted. |
| Host `$HOME`, keychain, `docker.sock` | Never mounted. Only named volumes are accepted. |
| Host CLI sessions | Each agent logs in separately, inside its own auth volume. |
| Privileges | Agent runs as `node`, all capabilities dropped, `no-new-privileges`. |

## Not protected

- **The agent's sandbox login.** Everything in the container runs as the same user, so a
  malicious MCP server or plugin can read the agent's auth volume and the gateway
  configuration, including configured HTTP headers and `env` values. Use test accounts.
- **Remote side effects.** With `network.mode: open` (default) anything in the sandbox can call
  any host.
- **Trace integrity.** Traces are written from inside the sandbox; a hostile process running as
  the same user can forge or delete them.
- **Container escapes.** Containers share the host (or Docker VM) kernel. See below.
- **Unredacted surfaces.** Redaction covers MCP arguments, responses, errors, the stored
  prompt and the agent output saved to the database. It does **not** cover the workspace diff or
  what is echoed live to your terminal.

## Network egress

```yaml
network:
  mode: allowlist          # open (default) | allowlist | none
  allow:
    - api.anthropic.com    # the agent's model API must be listed
    - "*.example.com"      # subdomains only, ports 80 and 443
    - localhost.test:8080  # explicit port
```

`allowlist` puts the agent on an internal Docker network whose only way out is a small HTTP
proxy that checks host and port. Traffic that ignores `HTTP(S)_PROXY` has no route, so it fails
closed. Refused destinations are printed as warnings. `none` removes networking altogether, so
only fully offline scenarios work.

Limits: the proxy filters by the requested host name and does not inspect TLS, and DNS lookups
through Docker's resolver are not filtered, so DNS remains a possible exfiltration channel.

## Redaction

Common credential shapes and sensitive key names are always masked. Add your own:

```yaml
redaction:
  keys: ["^customer_id$"]
  patterns: ["ACME-[0-9]{6}"]
```

`tracecage run --unredacted` turns masking off for debugging and prints a warning.

## Direct QA sessions

`tracecage qa` runs a stdio MCP server with no agent, so the sandbox holds no login.

- The host only reads the files named in the profile's `include`, once, and refuses paths outside
  the root, links, special files and oversize inputs. Nothing from the project runs on the host.
- The container has no network, mounts, volumes, published ports or host environment. Its root
  filesystem is read-only; writable paths (`/workspace`, `/tmp`, `/home/node`, `/dev/shm`, `/dev/mqueue`) are in memory.
  Memory, CPU, processes, lifetime, call count, argument size and output are bounded. The only
  channel is the attached stdin and stdout. Helper containers used to seed and diff agent
  workspaces also drop all capabilities with `no-new-privileges`, adding only the minimal file
  capabilities needed (`CHOWN`, `FOWNER`, `DAC_OVERRIDE` for seeding; `DAC_OVERRIDE` for diffing).
- Direct QA profiles reject unpinned package runners (`npx`, `bunx`, `bun x`, `pnpx`, `npm exec`,
  `pnpm dlx`, `yarn dlx`, `uvx`, `uv tool run`, also behind `cmd /c`, `sh -c` or `env`) in `target`
  and `prepare`. Pin an exact version, or pass `--no-install` to run a tool already in `include` or
  the image. `tracecage run` only warns, and its agent network is `open` unless `network.mode` says
  otherwise. The detection reads the command line, not the scripts it starts.
- Scenarios can assert no unexpected writes outside `/workspace` (`outside_writes`) and no env var
  or credential leaks in responses and error payloads (`no_env_leak`, which reports only variable
  names or labels).
- The only values sent in are the snapshot and the profile's `target.env`. Do not put real
  credentials there.
- A session is removed when it closes. If the host process dies, the sandbox stops when its input
  closes or its lifetime ends, and the next session removes it once expired.

**Evidence is not proof.** The recorder runs inside the sandbox beside the code under test, as the
same user. Hostile code can forge or suppress recorded calls and tool results. Treat discovery
metadata, results and traces as untrusted input. Results returned by the programmatic API are not
redacted; the CLI report and the trace store are, using the built-in patterns, the profile's
redaction rules and its `target.env` values of six characters or more.

Out of scope here: remote (HTTP) targets, and skills or plugins that need an agent. Test those with
`tracecage run`.

## Local trace removal

`tracecage remove <run-id>` deletes one finished run's local SQLite rows and its artifact
directory under `TRACECAGE_HOME` after an exact-id confirmation. It does not touch agent auth
volumes, source workspaces, other batch members, or remote systems. This is ordinary local
deletion, not secure erasure: copies, backups, filesystem remnants, remote model/MCP/telemetry
data, and side effects already caused by the run can remain.

## Telemetry

```yaml
otel:
  endpoint: http://localhost:4318   # OTLP/HTTP; /v1/traces is appended
  headers:
    Authorization: Basic <token>
```

One trace per run, with a span per `tools/call`. Arguments and responses are not exported.

## MicroVM isolation (evaluation)

A container is not a strong boundary against deliberately hostile code. Options considered:

| Option | Isolation | Fit |
| --- | --- | --- |
| OCI runtime override (`runtime:`) | Whatever the runtime provides (Kata Containers: microVM; gVisor: user-space kernel) | Smallest change; Linux hosts with the runtime installed in Docker. |
| [Docker Sandboxes](https://www.docker.com/products/docker-sandboxes) | microVM | Separate product and CLI; would need a second backend beside the Docker one. |
| Firecracker directly | microVM | Linux + KVM only; TraceCage would own images, networking and volumes. |

Prototype: the scenario key `runtime` is passed to `docker create --runtime`, so a registered
microVM runtime can be tried without code changes:

```yaml
runtime: kata
```

This has **not** been validated against Kata or gVisor. It only applies to the agent container,
and volume copy and network behaviour must be checked per runtime before relying on it.
Recommendation: keep the Docker backend as the default and evaluate Kata on a Linux host before
designing a second backend for Docker Sandboxes.
