import { describe, expect, test } from "bun:test";
import { type McpInvocation, type RunRecord, parseConfig, redact, toOtlp } from "../src/index.js";

const yaml = "version: 1\nname: n\nagents: [claude]\nprompt: p\n";

describe("security config", () => {
  test("defaults keep existing scenarios open and valid", () => {
    const config = parseConfig(yaml);
    expect(config.network).toEqual({ mode: "open", allow: [] });
    expect(config.redaction).toEqual({ keys: [], patterns: [] });
  });

  test("rejects invalid patterns and allowlist entries", () => {
    expect(() => parseConfig(`${yaml}redaction: { patterns: ["("] }`)).toThrow(
      "valid regular expression",
    );
    expect(() => parseConfig(`${yaml}network: { allow: ["http://x/y"] }`)).toThrow("host[:port]");
  });

  test("custom rules mask matching keys and patterns", () => {
    const rules = parseConfig(
      `${yaml}redaction: { keys: ["^customer$"], patterns: ["ACME-[0-9]+"] }`,
    ).redaction;
    expect(redact({ customer: "bob", note: "id ACME-42" }, rules)).toEqual({
      customer: "[REDACTED]",
      note: "id [REDACTED]",
    });
  });
});

describe("toOtlp", () => {
  const run: RunRecord = {
    id: "r",
    agent: "claude",
    scenarioName: "s",
    prompt: "p",
    status: "success",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:02.000Z",
    workspaceSrc: "/w",
  };
  const call: McpInvocation = {
    serverName: "a",
    transport: "stdio",
    method: "tools/call",
    toolName: "echo",
    args: { text: "private" },
    latencyMs: 500,
    status: "error",
    errorClass: "tool",
    createdAt: "2026-01-01T00:00:01.000Z",
  };

  test("emits a root span and one child per tool call, without payloads", () => {
    const body = toOtlp(run, [call, { ...call, method: "initialize" }]);
    const spans = body.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
    expect(spans.map((s) => s.name)).toEqual(["tracecage.run s", "tools/call echo"]);
    expect(spans[1]).toMatchObject({
      traceId: spans[0]?.traceId,
      parentSpanId: spans[0]?.spanId,
      startTimeUnixNano: "1767225600500000000",
      endTimeUnixNano: "1767225601000000000",
      status: { code: 2 },
    });
    expect(spans[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(body)).not.toContain("private");
  });
});
