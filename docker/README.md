# docker/

One image per agent, all built on `base/`. `tracecage auth <agent>` and `tracecage run` build the
image the first time it is needed.

| Directory   | Agent (pinned)        | Auth volume               | Mounted at                         |
| ----------- | --------------------- | ------------------------- | ---------------------------------- |
| `claude/`   | Claude Code 2.1.357   | `tracecage-auth-claude`   | `/home/node/.claude`               |
| `codex/`    | Codex 0.180.0         | `tracecage-auth-codex`    | `/home/node/.codex`                |
| `opencode/` | OpenCode 1.19.6       | `tracecage-auth-opencode` | `/home/node/.local/share/opencode` |
| `agy/`      | Antigravity CLI 1.6.3 | `tracecage-auth-agy`      | `/home/node/.gemini`               |

Images are not rebuilt automatically after a Dockerfile change: remove the old tag first.

Live tests need a Docker daemon: `TRACECAGE_DOCKER_TESTS=1 bun test`.
