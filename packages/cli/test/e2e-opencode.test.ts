import { describe, test } from "bun:test";
import { type AgentAdapter, opencodeAdapter } from "@tracecage/core";
import { echoScenario, live } from "./e2e-scenario.js";
import { chatModel } from "./fixtures/fake-model.js";

/** The real adapter, plus a model provider that points at the scripted API. */
function withModel(url: string): AgentAdapter {
  return {
    ...opencodeAdapter,
    configFiles: (ctx) =>
      opencodeAdapter.configFiles(ctx).map((file) => ({
        ...file,
        content: JSON.stringify({
          ...JSON.parse(file.content),
          model: "fake/test",
          small_model: "fake/test",
          provider: {
            fake: {
              npm: "@ai-sdk/openai-compatible",
              options: { baseURL: `${url}/v1`, apiKey: "test-key" },
              models: { test: { tool_call: true } },
            },
          },
        }),
      })),
  };
}

describe.skipIf(!live)("opencode end to end", () => {
  test("routes stdio and HTTP MCP calls through the gateway", async () => {
    const model = chatModel(["local_echo", "remote_echo"]);
    try {
      await echoScenario(withModel(model.url));
    } finally {
      model.stop();
    }
  }, 600_000);
});
