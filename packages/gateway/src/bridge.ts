import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Recorder } from "./recorder.js";

const TRANSPORT_ERROR = -32000;

type VersionedTransport = Transport & { setProtocolVersion?: (version: string) => void };

const log = (message: string) => process.stderr.write(`[tracecage-gateway] ${message}\n`);

/**
 * Pipes JSON-RPC frames between the agent-facing transport and the real MCP server,
 * observing them without rewriting them. Diagnostics go to stderr only.
 */
export async function bridge(
  client: Transport,
  upstream: VersionedTransport,
  recorder: Recorder,
): Promise<void> {
  let closed = false;
  let upstreamFailure: string | undefined;

  const fail = (id: string | number, reason: string) => {
    const error: JSONRPCMessage = {
      jsonrpc: "2.0",
      id,
      error: { code: TRANSPORT_ERROR, message: `MCP server unreachable: ${reason}` },
    };
    return client.send(error).catch((cause) => log(`could not reply to agent: ${cause}`));
  };
  const close = async (reason: string) => {
    if (closed) return;
    closed = true;
    await Promise.all(recorder.abort(reason).map((id) => fail(id, reason)));
    await Promise.allSettled([client.close(), upstream.close()]);
  };

  upstream.onmessage = (message) => {
    if ("result" in message && typeof message.result.protocolVersion === "string") {
      upstream.setProtocolVersion?.(message.result.protocolVersion);
    }
    recorder.response(message);
    client.send(message).catch((error) => log(`could not reply to agent: ${error}`));
  };
  upstream.onerror = (error) => log(`upstream: ${error.message}`);
  upstream.onclose = () => void close("server closed the connection");

  try {
    await upstream.start();
  } catch (error) {
    upstreamFailure = error instanceof Error ? error.message : String(error);
    log(`upstream failed to start: ${upstreamFailure}`);
  }

  client.onmessage = (message) => {
    recorder.request(message);
    const id = "method" in message && "id" in message ? message.id : undefined;
    const reject = (reason: string) => {
      if (id === undefined) return;
      recorder.transportError(id, reason);
      void fail(id, reason);
    };
    if (upstreamFailure) return reject(upstreamFailure);
    upstream.send(message).catch((error: Error) => reject(error.message));
  };
  client.onerror = (error) => log(`agent side: ${error.message}`);
  client.onclose = () => void close("agent closed the connection");
  await client.start();
}
