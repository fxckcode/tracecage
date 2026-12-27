import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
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
  env?: Record<string, string>,
): GatewayPlan {
  const config: GatewayConfig = {
    eventsPath: `${OUTPUT_DIR}/${EVENTS_FILE}`,
    port: PORT,
    servers,
    redaction,
    env,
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

/**
 * Bundles an in-container entry point into a single Node module and returns its host path.
 * Runs `bun build` in a child process: in-process `Bun.build` fails on Windows once the
 * process has spawned many subprocesses, which a multi-agent run does.
 */
async function bundleEntry(source: string, output: string): Promise<string> {
  const bundle = join(mkdtempSync(join(tmpdir(), "tracecage-gateway-")), output);
  const prebuilt = join(import.meta.dir, output);
  if (existsSync(prebuilt)) {
    copyFileSync(prebuilt, bundle);
    return bundle;
  }
  const entry = join(import.meta.dir, source);
  const child = Bun.spawn(
    [process.execPath, "build", entry, "--target=node", `--outfile=${bundle}`],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [errors, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (exitCode !== 0) throw new Error(`gateway build failed: ${errors}`);
  return bundle;
}

export const buildGatewayBundle = () => bundleEntry("main.ts", "gateway.mjs");

/** The driver `openQaSession` runs inside a QA sandbox. */
export const buildQaDriverBundle = () => bundleEntry("qa-driver.ts", "qa-driver.mjs");
