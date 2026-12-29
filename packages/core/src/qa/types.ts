/**
 * Port between the QA session runtime (#65) and the scenario evaluator (#66).
 * Everything a target returns is untrusted data.
 */
export interface QaToolInfo {
  name: string;
  description?: string;
  inputSchema: unknown;
}

export interface QaCallResult {
  /** The tool reported a failure (`isError`) or the call could not complete. */
  isError: boolean;
  content: unknown;
  structuredContent?: unknown;
  /** Set when the call failed below the tool level: JSON-RPC error, timeout, crash. */
  protocolError?: string;
  /** The protocol error before redaction, with its data. Only for leak checks: never report it. */
  rawError?: string;
  errorKind?: "json_rpc" | "execution" | "invalid_args";
  latencyMs: number;
}

export interface QaCallOptions {
  validate?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** An identity of the profile; the target as configured when absent. */
  identity?: string;
}

export interface QaDriver {
  listTools(identity?: string): Promise<QaToolInfo[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: QaCallOptions,
  ): Promise<QaCallResult>;
}
