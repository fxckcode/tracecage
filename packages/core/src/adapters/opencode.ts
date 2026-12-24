import type { AgentAdapter, GatewayEndpoint } from "../adapter.js";

const HOME = "/home/node";
// V1 layout (pinned 1.x): auth.json and session state live here.
const DATA = `${HOME}/.local/share/opencode`;
const CONFIG = `${HOME}/.config/opencode`;

function mcpEntry(endpoint: GatewayEndpoint) {
  return endpoint.transport === "stdio"
    ? { type: "local", command: [endpoint.command, ...endpoint.args], enabled: true }
    : { type: "remote", url: endpoint.url, enabled: true };
}

export const opencodeAdapter: AgentAdapter = {
  id: "opencode",
  displayName: "OpenCode",
  image: "tracecage/opencode:1.19.6",
  dockerfile: "opencode",
  authVolume: "tracecage-auth-opencode",
  authMountPath: DATA,
  // Global config directories, outside both the auth volume and the workspace diff.
  skillsMountPath: `${CONFIG}/skills`,
  pluginsMountPath: `${CONFIG}/plugins`,
  configFiles: ({ gatewayEndpoints }) => [
    {
      path: `${CONFIG}/opencode.json`,
      content: JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        autoupdate: false,
        share: "disabled",
        mcp: Object.fromEntries(gatewayEndpoints.map((e) => [e.name, mcpEntry(e)])),
      }),
    },
  ],
  // Permission prompts are auto-approved on purpose: the container is the sandbox.
  runCommand: (prompt: string) => ["opencode", "run", "--auto", "--", prompt],
  authCommand: () => ["opencode", "auth", "login"],
};
