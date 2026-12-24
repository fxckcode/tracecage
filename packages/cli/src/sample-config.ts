export const SAMPLE_CONFIG = `# TraceCage scenario — see https://github.com/fxckcode/tracecage
version: 1
name: echo-smoke
agents: [claude, codex]
workspace: ./workspace
prompt: "Call the echo tool with 'hello'"
timeout_seconds: 300
mcp_servers:
  - name: ref-stdio
    transport: stdio
    command: bun
    args: ["fixtures/echo-server.ts"]
skills: []
plugins: []
`;
