import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import {
  type ErrorClass,
  type McpInvocation,
  type RedactionOptions,
  redact,
} from "@tracecage/core";

const RECORDED_METHODS = new Set(["initialize", "tools/list", "tools/call"]);

interface Pending {
  method: string;
  toolName?: string;
  args?: unknown;
  startedAt: number;
}

export type Emit = (invocation: McpInvocation) => void;

/** Correlates client requests with server responses and classifies the outcome. */
export class Recorder {
  private readonly pending = new Map<string | number, Pending>();

  constructor(
    private readonly server: { name: string; transport: McpInvocation["transport"] },
    private readonly emit: Emit,
    private readonly redaction: RedactionOptions = {},
    private readonly now: () => number = performance.now.bind(performance),
  ) {}

  request(message: JSONRPCMessage): void {
    if (!("method" in message) || !("id" in message)) return;
    if (!RECORDED_METHODS.has(message.method)) return;
    const params = (message.params ?? {}) as { name?: string; arguments?: unknown };
    const isCall = message.method === "tools/call";
    this.pending.set(message.id, {
      method: message.method,
      toolName: isCall ? params.name : undefined,
      args: isCall ? params.arguments : message.params,
      startedAt: this.now(),
    });
  }

  response(message: JSONRPCMessage): void {
    if ("method" in message || !("id" in message) || message.id === undefined) return;
    if ("error" in message) {
      this.finish(message.id, "json_rpc", message.error, message.error.message);
    } else if ("result" in message) {
      const result = message.result as { isError?: boolean; content?: { text?: string }[] };
      const failed = result.isError === true;
      this.finish(
        message.id,
        failed ? "tool" : null,
        result,
        failed ? result.content?.[0]?.text : undefined,
      );
    }
  }

  transportError(id: string | number, error: unknown): void {
    this.finish(id, "transport", undefined, error instanceof Error ? error.message : String(error));
  }

  /** Fails every in-flight request and returns their ids. */
  abort(reason: string): (string | number)[] {
    const ids = [...this.pending.keys()];
    for (const id of ids) this.transportError(id, reason);
    return ids;
  }

  private finish(
    id: string | number,
    errorClass: ErrorClass | null,
    response: unknown,
    errorMessage?: string,
  ): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    this.emit({
      serverName: this.server.name,
      transport: this.server.transport,
      method: pending.method,
      toolName: pending.toolName,
      args: redact(pending.args, this.redaction),
      response: redact(response, this.redaction),
      latencyMs: Math.round((this.now() - pending.startedAt) * 100) / 100,
      status: errorClass ? "error" : "ok",
      errorClass,
      errorMessage: errorMessage && String(redact(errorMessage, this.redaction)),
      createdAt: new Date().toISOString(),
    });
  }
}
