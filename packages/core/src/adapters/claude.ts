import type { AdapterContext, AgentAdapter, GatewayEndpoint } from "../adapter.js";

const HOME = "/home/node/.claude";
const MCP_CONFIG = "/tracecage/agent/mcp.json";
const PLUGINS = "/tracecage/agent/plugins";

function mcpEntry(endpoint: GatewayEndpoint) {
  return endpoint.transport === "stdio"
    ? { type: "stdio", command: endpoint.command, args: endpoint.args }
    : { type: "http", url: endpoint.url };
}

export const claudeAdapter: AgentAdapter = {
  id: "claude",
  displayName: "Claude Code",
  image: "tracecage/claude:2.1.357",
  dockerfile: "claude",
  authVolume: "tracecage-auth-claude",
  authMountPath: HOME,
  skillsMountPath: `${HOME}/skills`,
  pluginsMountPath: PLUGINS,
  cleanPaths: [`${HOME}/skills`],
  qa: { api: "anthropic", plugins: true, fixtures: true },
  // Passed with --strict-mcp-config, so nothing persisted in the volume is loaded.
  configFiles: ({ gatewayEndpoints }) => [
    {
      path: MCP_CONFIG,
      content: JSON.stringify({
        mcpServers: Object.fromEntries(gatewayEndpoints.map((e) => [e.name, mcpEntry(e)])),
      }),
    },
  ],
  // Permission prompts are bypassed on purpose: the container is the sandbox.
  runCommand: (prompt: string, ctx: AdapterContext) => [
    "claude",
    "-p",
    "--permission-mode",
    "bypassPermissions",
    "--strict-mcp-config",
    "--mcp-config",
    MCP_CONFIG,
    ...(ctx.config.plugins.length ? ["--plugin-dir", PLUGINS] : []),
    "--",
    prompt,
  ],
  authCommand: () => ["claude", "auth", "login"],
};
