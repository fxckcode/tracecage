# TraceCage

Local Docker QA lab for testing MCP servers, skills and plugins across CLI agents
(Claude Code, Codex, OpenCode and Antigravity). Each agent runs in a sandbox, and every
MCP call is recorded for a local dashboard.

Requires [Bun](https://bun.sh) 1.3 or newer and a running Docker daemon.

```sh
bun add -g tracecage

tracecage doctor          # check Bun and Docker
tracecage init            # write a starter tracecage.yaml
tracecage auth claude     # log in once, stored in a Docker volume
tracecage run --config tracecage.yaml --agents claude
tracecage dashboard
```

Documentation, supported agents and security notes:
<https://github.com/fxckcode/tracecage#readme>

License: MIT
