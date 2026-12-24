/**
 * Runs the shared adapter contract suite (packages/core/tests/adapter-contract.ts)
 * against every registered adapter, with the real runner and real gateway plan.
 * agy has no scripted model (it only talks to Google's backend), so its
 * Docker-gated live scenario is covered by test/e2e-agy.test.ts instead.
 */
import {
  ADAPTERS,
  AGENT_IDS,
  type AgentAdapter,
  claudeAdapter,
  codexAdapter,
  opencodeAdapter,
} from "@tracecage/core";
import { planGateway } from "@tracecage/gateway";
import { defineAdapterContract } from "../../core/tests/adapter-contract.js";
import { runAgent } from "../src/runner.js";
import { echoScenario } from "./e2e-scenario.js";
import { anthropicModel, chatModel, responsesModel } from "./fixtures/fake-model.js";

const plan = (servers: Parameters<typeof planGateway>[0]) => planGateway(servers);

const liveScenarios: Partial<Record<AgentAdapter["id"], (a: AgentAdapter) => Promise<void>>> = {
  claude: async (adapter) => {
    const model = anthropicModel(["mcp__local__echo", "mcp__remote__echo"]);
    try {
      await echoScenario(adapter, {
        ANTHROPIC_BASE_URL: model.url,
        ANTHROPIC_API_KEY: "test-key",
        ENABLE_TOOL_SEARCH: "false",
      });
    } finally {
      model.stop();
    }
  },
  codex: async (adapter) => {
    const model = responsesModel([
      { namespace: "mcp__local", name: "echo" },
      { namespace: "mcp__remote", name: "echo" },
    ]);
    const withModel: AgentAdapter = {
      ...adapter,
      configFiles: (ctx) =>
        adapter.configFiles(ctx).map((file) =>
          file.path.endsWith("config.toml")
            ? {
                ...file,
                content: `model = "gpt-5-codex"\nmodel_provider = "fake"\n${file.content}
[model_providers.fake]
name = "fake"
base_url = "${model.url}/v1"
wire_api = "responses"
`,
              }
            : file,
        ),
    };
    try {
      await echoScenario(withModel);
    } finally {
      model.stop();
    }
  },
  opencode: async (adapter) => {
    const model = chatModel(["local_echo", "remote_echo"]);
    const withModel: AgentAdapter = {
      ...adapter,
      configFiles: (ctx) =>
        adapter.configFiles(ctx).map((file) => ({
          ...file,
          content: JSON.stringify({
            ...JSON.parse(file.content),
            model: "fake/test",
            small_model: "fake/test",
            provider: {
              fake: {
                npm: "@ai-sdk/openai-compatible",
                options: { baseURL: `${model.url}/v1`, apiKey: "test-key" },
                models: { test: { tool_call: true } },
              },
            },
          }),
        })),
    };
    try {
      await echoScenario(withModel);
    } finally {
      model.stop();
    }
  },
};

for (const id of AGENT_IDS) {
  defineAdapterContract(ADAPTERS[id], {
    runAgent,
    dockerTests: true,
    planGateway: plan,
    liveScenario: liveScenarios[id],
  });
}
