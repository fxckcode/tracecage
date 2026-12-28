# TraceCage

Local Docker QA lab for testing MCP servers, skills and plugins across CLI agents
(Claude Code, Codex, OpenCode and Antigravity). Each agent runs in a sandbox, and every
MCP call is recorded for a local dashboard.

Requires [Bun](https://bun.sh) 1.3 or newer and a running Docker daemon.

```sh
bun add -g tracecage      # or: npm install -g tracecage

tracecage doctor          # check Bun and Docker
tracecage init            # write tracecage.yaml and a workspace with an echo MCP server
tracecage auth claude     # log in once, stored in a Docker volume
tracecage run --config tracecage.yaml --agents claude
tracecage dashboard       # http://127.0.0.1:4319
```

The first use of an agent builds its Docker image, which takes a few minutes.

Documentation, supported agents and security notes:
<https://github.com/fxckcode/tracecage#readme>

License: MIT
