import type { AgentAdapter } from "../adapter.js";
import { AGENT_IDS, type AgentId } from "../config.js";
import { agyAdapter } from "./agy.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { opencodeAdapter } from "./opencode.js";

export const ADAPTERS: Record<AgentId, AgentAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  opencode: opencodeAdapter,
  agy: agyAdapter,
};

export function adapterFor(id: string): AgentAdapter {
  const known = AGENT_IDS.find((agent) => agent === id);
  if (!known) throw new Error(`unknown agent "${id}" (expected ${AGENT_IDS.join("|")})`);
  return ADAPTERS[known];
}

export { agyAdapter, claudeAdapter, codexAdapter, opencodeAdapter };
