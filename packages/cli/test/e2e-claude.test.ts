import { describe, test } from "bun:test";
import { claudeAdapter } from "@tracecage/core";
import { echoScenario, live } from "./e2e-scenario.js";
import { anthropicModel } from "./fixtures/fake-model.js";

describe.skipIf(!live)("claude end to end", () => {
  test("routes stdio and HTTP MCP calls through the gateway", async () => {
    const model = anthropicModel(["mcp__local__echo", "mcp__remote__echo"]);
    try {
      await echoScenario(claudeAdapter, {
        ANTHROPIC_BASE_URL: model.url,
        ANTHROPIC_API_KEY: "test-key",
        ENABLE_TOOL_SEARCH: "false",
      });
    } finally {
      model.stop();
    }
  }, 600_000);
});
