import { randomBytes } from "node:crypto";
import type { McpInvocation, RunRecord } from "./trace.js";

const INTERNAL = 1;
const CLIENT = 3;
const OK = 1;
const ERROR = 2;

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const nanos = (ms: number) => `${BigInt(Math.round(ms * 1000)) * 1000n}`;

function attributes(values: Record<string, string | number | undefined>) {
  return Object.entries(values)
    .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
    .map(([key, value]) => ({
      key,
      value: typeof value === "number" ? { intValue: `${value}` } : { stringValue: value },
    }));
}

/**
 * OTLP/HTTP JSON for one run: a root span plus one child per `tools/call`. Arguments and
 * responses are deliberately left out so payloads never leave the machine.
 */
export function toOtlp(run: RunRecord, invocations: McpInvocation[]) {
  const traceId = hex(16);
  const rootId = hex(8);
  const root = {
    traceId,
    spanId: rootId,
    name: `tracecage.run ${run.scenarioName}`,
    kind: INTERNAL,
    startTimeUnixNano: nanos(Date.parse(run.startedAt)),
    endTimeUnixNano: nanos(Date.parse(run.finishedAt ?? run.startedAt)),
    attributes: attributes({
      "tracecage.run.id": run.id,
      "tracecage.run.status": run.status,
      "tracecage.agent": run.agent,
    }),
    status: { code: run.status === "success" ? OK : ERROR },
  };
  const calls = invocations
    .filter((call) => call.method === "tools/call")
    .map((call) => {
      const end = Date.parse(call.createdAt);
      return {
        traceId,
        spanId: hex(8),
        parentSpanId: rootId,
        name: `tools/call ${call.toolName ?? ""}`.trim(),
        kind: CLIENT,
        startTimeUnixNano: nanos(end - call.latencyMs),
        endTimeUnixNano: nanos(end),
        attributes: attributes({
          "mcp.method.name": call.method,
          "gen_ai.tool.name": call.toolName,
          "tracecage.mcp.server": call.serverName,
          "tracecage.mcp.transport": call.transport,
          "error.type": call.errorClass ?? undefined,
        }),
        status: { code: call.status === "ok" ? OK : ERROR },
      };
    });
  return {
    resourceSpans: [
      {
        resource: { attributes: attributes({ "service.name": "tracecage" }) },
        scopeSpans: [{ scope: { name: "tracecage" }, spans: [root, ...calls] }],
      },
    ],
  };
}

export async function exportOtlp(
  target: { endpoint: string; headers?: Record<string, string> },
  run: RunRecord,
  invocations: McpInvocation[],
): Promise<void> {
  const base = target.endpoint.replace(/\/+$/, "");
  const url = base.endsWith("/v1/traces") ? base : `${base}/v1/traces`;
  const response = await fetch(url, {
    method: "POST",
    headers: { ...target.headers, "content-type": "application/json" },
    body: JSON.stringify(toOtlp(run, invocations)),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`OTLP export failed: HTTP ${response.status}`);
}
