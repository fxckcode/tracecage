import type { AdapterContext, AgentAdapter, GatewayEndpoint } from "../adapter.js";

const HOME = "/home/node/.gemini";
const CONFIG = `${HOME}/config`;
const PLUGINS = "/tracecage/agent/plugins";

function mcpEntry(endpoint: GatewayEndpoint) {
  return endpoint.transport === "stdio"
    ? { command: endpoint.command, args: endpoint.args }
    : { serverUrl: endpoint.url };
}

export const agyAdapter: AgentAdapter = {
  id: "agy",
  displayName: "Antigravity CLI",
  image: "tracecage/agy:1.6.3",
  dockerfile: "agy",
  authVolume: "tracecage-auth-agy",
  // Credentials and antigravity-cli/settings.json both live under ~/.gemini.
  authMountPath: HOME,
  skillsMountPath: `${CONFIG}/skills`,
  pluginsMountPath: PLUGINS,
  cleanPaths: [`${CONFIG}/skills`, `${CONFIG}/plugins`],
  configFiles: ({ gatewayEndpoints }) => [
    {
      path: `${CONFIG}/mcp_config.json`,
      content: JSON.stringify({
        mcpServers: Object.fromEntries(gatewayEndpoints.map((e) => [e.name, mcpEntry(e)])),
      }),
    },
  ],
  // Permission prompts are bypassed on purpose: the container is the sandbox.
  runCommand: (prompt: string, { config }: AdapterContext) => {
    const flags = ["--dangerously-skip-permissions", "--no-server"];
    if (!config.plugins.length) return ["agy", ...flags, `--print=${prompt}`];
    // Plugin names are validated as plain directory names before they reach this script.
    const install = config.plugins.map((p) => `agy plugin install '${PLUGINS}/${p.name}' >&2`);
    const script = [...install, `exec agy ${flags.join(" ")} --print="$1"`].join(" && ");
    return ["sh", "-c", script, "sh", prompt];
  },
  authCommand: () => ["agy", "login", "--no-browser"],
};
