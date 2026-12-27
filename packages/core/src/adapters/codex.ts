import type { AdapterContext, AgentAdapter, GatewayEndpoint } from "../adapter.js";

const HOME = "/home/node";
const CODEX_HOME = `${HOME}/.codex`;
const PLUGINS = `${HOME}/.agents/plugins`;
const MARKETPLACE = "tracecage";

// JSON string and array literals are valid TOML.
const toml = JSON.stringify;

function mcpTable(endpoint: GatewayEndpoint): string {
  const header = `[mcp_servers.${toml(endpoint.name)}]`;
  return endpoint.transport === "stdio"
    ? `${header}\ncommand = ${toml(endpoint.command)}\nargs = ${toml(endpoint.args)}\n`
    : `${header}\nurl = ${toml(endpoint.url)}\n`;
}

function marketplace(names: string[]): string {
  return JSON.stringify({
    name: MARKETPLACE,
    plugins: names.map((name) => ({
      name,
      source: { source: "local", path: `./.agents/plugins/${name}` },
      policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
      category: "Productivity",
    })),
  });
}

export const codexAdapter: AgentAdapter = {
  id: "codex",
  displayName: "Codex",
  image: "tracecage/codex:0.180.0",
  dockerfile: "codex",
  authVolume: "tracecage-auth-codex",
  authMountPath: CODEX_HOME,
  skillsMountPath: `${HOME}/.agents/skills`,
  pluginsMountPath: PLUGINS,
  // Installed plugins are cached in the auth volume.
  cleanPaths: [`${CODEX_HOME}/plugins`],
  qa: { api: "responses" },
  // config.toml is rewritten on every run; auth.json next to it is left alone.
  configFiles: ({ config, gatewayEndpoints }) => [
    {
      path: `${CODEX_HOME}/config.toml`,
      content: ['cli_auth_credentials_store = "file"\n', ...gatewayEndpoints.map(mcpTable)].join(
        "\n",
      ),
    },
    ...(config.plugins.length
      ? [
          {
            path: `${PLUGINS}/marketplace.json`,
            content: marketplace(config.plugins.map((p) => p.name)),
          },
        ]
      : []),
  ],
  // Approvals and Codex's own sandbox are bypassed on purpose: the container is the sandbox.
  runCommand: (prompt: string, { config }: AdapterContext) => {
    const exec = [
      "codex",
      "exec",
      "--dangerously-bypass-approvals-and-sandbox",
      "--skip-git-repo-check",
    ];
    if (!config.plugins.length) return [...exec, "--", prompt];
    // Plugin names are validated as plain directory names before they reach this script.
    const install = config.plugins.map((p) => `codex plugin add '${p.name}@${MARKETPLACE}' >&2`);
    const script = [...install, `exec ${exec.join(" ")} -- "$1"`].join(" && ");
    return ["sh", "-c", script, "sh", prompt];
  },
  authCommand: () => ["codex", "login", "--device-auth"],
};
