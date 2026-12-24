/**
 * Deterministic reference tools shared by the fixture MCP servers.
 * `handleToolCall` returns a CallToolResult or throws for an unknown tool.
 */
export const TOOLS = [
  {
    name: "echo",
    description: "Echo the given text back verbatim",
    inputSchema: {
      type: "object" as const,
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "fail_tool",
    description: "Always returns a tool-level error (isError: true)",
    inputSchema: {
      type: "object" as const,
      properties: { reason: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "slow_tool",
    description: "Sleeps for `ms` milliseconds (default 250) then responds",
    inputSchema: {
      type: "object" as const,
      properties: { ms: { type: "number" } },
      additionalProperties: false,
    },
  },
];

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function handleToolCall(
  name: string,
  args: Record<string, unknown> | undefined,
): Promise<ToolResult> {
  switch (name) {
    case "echo":
      return { content: [{ type: "text", text: String(args?.text ?? "") }] };
    case "fail_tool":
      return {
        content: [
          { type: "text", text: `fail_tool: ${String(args?.reason ?? "no reason given")}` },
        ],
        isError: true,
      };
    case "slow_tool": {
      const ms = typeof args?.ms === "number" && args.ms >= 0 ? args.ms : 250;
      await sleep(ms);
      return { content: [{ type: "text", text: `slept ${ms}ms` }] };
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}
