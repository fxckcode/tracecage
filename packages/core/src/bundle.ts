import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentAdapter } from "./adapter.js";
import type { TraceCageConfig } from "./config.js";

export interface BundleMount {
  /** Absolute host path to copy from. */
  from: string;
  /** Absolute in-container path to copy to. */
  to: string;
}

/**
 * Maps one `skills`/`plugins` bundle in tracecage.yaml onto each adapter's own
 * mount paths (`~/.claude/skills`, `~/.agents/skills`, ...). Resolves bundle
 * paths against the config file's directory and validates names as plain
 * directory names. Throws a descriptive error when the agent lacks a mount
 * path for a configured kind, or when a path is missing/invalid.
 */
export function resolveBundleMounts(
  config: TraceCageConfig,
  adapter: AgentAdapter,
  configDir: string,
): BundleMount[] {
  const extras = (kind: "skills" | "plugins", mountPath?: string) => {
    if (config[kind].length && !mountPath) {
      throw new Error(`${adapter.displayName} does not support ${kind}`);
    }
    return config[kind].map(({ name, path }) => {
      const from = resolve(configDir, path);
      if (!existsSync(from)) throw new Error(`${kind} "${name}": path not found: ${from}`);
      if (!/^[\w.-]+$/.test(name) || name.startsWith(".")) {
        throw new Error(`${kind} name must be a plain directory name: ${name}`);
      }
      return { from, to: `${mountPath}/${name}` };
    });
  };
  return [
    ...extras("skills", adapter.skillsMountPath),
    ...extras("plugins", adapter.pluginsMountPath),
  ];
}
