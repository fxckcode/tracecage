import type { AgentAdapter } from "../adapter.js";
import { AGENT_IDS, type AgentId } from "../config.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { opencodeAdapter } from "./opencode.js";

export const ADAPTERS: Partial<Record<AgentId, AgentAdapter>> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  opencode: opencodeAdapter,
};

export function adapterFor(id: string): AgentAdapter {
  const known = AGENT_IDS.find((agent) => agent === id);
  if (!known) throw new Error(`unknown agent "${id}" (expected ${AGENT_IDS.join("|")})`);
  const adapter = ADAPTERS[known];
  if (!adapter) throw new Error(`agent "${id}" has no adapter yet`);
  return adapter;
}

export { claudeAdapter, codexAdapter, opencodeAdapter };
