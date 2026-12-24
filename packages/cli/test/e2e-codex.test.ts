import { describe, test } from "bun:test";
import { type AgentAdapter, codexAdapter } from "@tracecage/core";
import { echoScenario, live } from "./e2e-scenario.js";
import { responsesModel } from "./fixtures/fake-model.js";

/** The real adapter, plus a model provider that points at the scripted API. */
function withModel(url: string): AgentAdapter {
  return {
    ...codexAdapter,
    configFiles: (ctx) =>
      codexAdapter.configFiles(ctx).map((file) =>
        file.path.endsWith("config.toml")
          ? {
              ...file,
              content: `model = "gpt-5-codex"\nmodel_provider = "fake"\n${file.content}
[model_providers.fake]
name = "fake"
base_url = "${url}/v1"
wire_api = "responses"
`,
            }
          : file,
      ),
  };
}

describe.skipIf(!live)("codex end to end", () => {
  test("routes stdio and HTTP MCP calls through the gateway", async () => {
    const model = responsesModel([
      { namespace: "mcp__local", name: "echo" },
      { namespace: "mcp__remote", name: "echo" },
    ]);
    try {
      await echoScenario(withModel(model.url));
    } finally {
      model.stop();
    }
  }, 600_000);
});
