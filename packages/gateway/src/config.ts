import { appendFileSync } from "node:fs";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpServerConfig, RedactionOptions } from "@tracecage/core";
import { type Emit, Recorder } from "./recorder.js";

export interface GatewayConfig {
  eventsPath: string;
  port: number;
  servers: McpServerConfig[];
  redaction: RedactionOptions;
}

export function upstreamFor(server: McpServerConfig): Transport {
  if (server.transport === "stdio") {
    return new StdioClientTransport({
      command: server.command,
      args: server.args,
      env: { ...getDefaultEnvironment(), ...server.env },
      stderr: "inherit",
    });
  }
  const url = new URL(server.url);
  const options = { requestInit: { headers: server.headers ?? {} } };
  return server.transport === "sse"
    ? new SSEClientTransport(url, options)
    : new StreamableHTTPClientTransport(url, options);
}

export function fileSink(path: string): Emit {
  return (invocation) => appendFileSync(path, `${JSON.stringify(invocation)}\n`);
}

export function recorderFor(config: GatewayConfig, server: McpServerConfig, emit: Emit): Recorder {
  const secrets = Object.values((server.transport === "stdio" ? server.env : server.headers) ?? {});
  return new Recorder(server, emit, {
    ...config.redaction,
    secrets: [...(config.redaction.secrets ?? []), ...secrets],
  });
}
