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
  latencyMs: number;
}

export interface QaCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface QaDriver {
  listTools(): Promise<QaToolInfo[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: QaCallOptions,
  ): Promise<QaCallResult>;
}
