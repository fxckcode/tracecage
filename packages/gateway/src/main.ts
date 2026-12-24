/**
 * Entry point bundled into each sandbox and run with Node.
 *
 *   gateway.mjs stdio <config.json> <server>   wrap one stdio MCP server
 *   gateway.mjs exec <config.json> -- <cmd>    serve HTTP endpoints while <cmd> runs
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { bridge } from "./bridge.js";
import { type GatewayConfig, fileSink, recorderFor, upstreamFor } from "./config.js";
import { serveHttp } from "./http.js";

async function main(): Promise<void> {
  const [mode, configPath, ...rest] = process.argv.slice(2);
  if (!configPath) throw new Error("usage: gateway <stdio|exec> <config.json> ...");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as GatewayConfig;
  const emit = fileSink(config.eventsPath);

  if (mode === "stdio") {
    const server = config.servers.find((s) => s.name === rest[0] && s.transport === "stdio");
    if (!server) throw new Error(`unknown stdio server: ${rest[0]}`);
    const client = new StdioServerTransport();
    await bridge(client, upstreamFor(server, config.env), recorderFor(config, server, emit));
    // The SDK transport does not notice end of input on its own.
    process.stdin.once("end", () => void client.close());
    return;
  }

  const [command, ...args] = rest.slice(rest.indexOf("--") + 1);
  if (mode !== "exec" || !command) throw new Error("usage: gateway exec <config.json> -- <cmd>");
  const http = await serveHttp(config, emit);
  const child = spawn(command, args, { stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => child.kill(signal));
  }
  const code = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (exitCode) => resolve(exitCode ?? 1));
  });
  http.closeAllConnections();
  http.close();
  process.exit(code);
}

main().catch((error: Error) => {
  process.stderr.write(`[tracecage-gateway] ${error.message}\n`);
  process.exit(1);
});
