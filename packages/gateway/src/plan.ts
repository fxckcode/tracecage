import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type GatewayEndpoint,
  type GeneratedFile,
  type McpServerConfig,
  OUTPUT_DIR,
  type RedactionOptions,
} from "@tracecage/core";
import type { GatewayConfig } from "./config.js";

export const GATEWAY_BUNDLE = "/tracecage/bin/gateway.mjs";
export const GATEWAY_CONFIG = "/tracecage/gateway.json";
export const EVENTS_FILE = "mcp-events.jsonl";
const PORT = 4100;

export interface GatewayPlan {
  /** What the agent's MCP configuration must point at. */
  endpoints: GatewayEndpoint[];
  files: GeneratedFile[];
  /** Wraps the agent command so HTTP endpoints exist while it runs. */
  wrap(command: string[]): string[];
}

export function planGateway(
  servers: McpServerConfig[],
  redaction: RedactionOptions = {},
): GatewayPlan {
  const config: GatewayConfig = {
    eventsPath: `${OUTPUT_DIR}/${EVENTS_FILE}`,
    port: PORT,
    servers,
    redaction,
  };
  return {
    endpoints: servers.map(
      (server): GatewayEndpoint =>
        server.transport === "stdio"
          ? {
              name: server.name,
              transport: "stdio",
              command: "node",
              args: [GATEWAY_BUNDLE, "stdio", GATEWAY_CONFIG, server.name],
            }
          : {
              name: server.name,
              transport: "streamable_http",
              url: `http://127.0.0.1:${PORT}/${server.name}/mcp`,
            },
    ),
    files: [{ path: GATEWAY_CONFIG, content: JSON.stringify(config) }],
    wrap: (command) => ["node", GATEWAY_BUNDLE, "exec", GATEWAY_CONFIG, "--", ...command],
  };
}

/** Bundles the in-container gateway into a single Node module and returns its host path. */
export async function buildGatewayBundle(): Promise<string> {
  const outdir = mkdtempSync(join(tmpdir(), "tracecage-gateway-"));
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "main.ts")],
    target: "node",
    outdir,
    naming: "gateway.mjs",
  });
  const [bundle] = result.outputs;
  if (!result.success || !bundle) {
    throw new Error(`gateway build failed: ${result.logs.join("\n")}`);
  }
  return bundle.path;
}
