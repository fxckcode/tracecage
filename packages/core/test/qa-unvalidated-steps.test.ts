import { expect, test } from "bun:test";
import { evaluateQaScenario } from "../src/index.js";

test("only steps that expect an error skip argument validation, samples included", async () => {
  const seen: [string, boolean | undefined][] = [];
  await evaluateQaScenario(
    {
      version: 1,
      name: "v",
      objective: "o",
      steps: [
        { id: "ok", tool: "good", expect: [{ type: "success" }] },
        { id: "bad", tool: "reject", expect: [{ type: "error" }] },
      ],
      benchmark: { step: "bad", samples: 1 },
    },
    {
      driver: {
        listTools: async () => ["good", "reject"].map((name) => ({ name, inputSchema: {} })),
        async callTool(name, _args, options) {
          seen.push([name, options?.validate]);
          return { isError: name === "reject", content: [], latencyMs: 1 };
        },
      },
    },
  );
  expect(seen).toEqual([
    ["good", undefined],
    ["reject", false],
    ["reject", false],
  ]);
});
