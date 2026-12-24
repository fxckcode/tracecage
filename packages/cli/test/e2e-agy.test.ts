/**
 * agy only talks to Google's authenticated backend, so there is no scripted-model scenario.
 * This checks that the pinned CLI reads the MCP config the adapter generates.
 */
import { describe, expect, test } from "bun:test";
import { agyAdapter, parseConfig, runSandbox } from "@tracecage/core";
import { planGateway } from "@tracecage/gateway";
import { ensureImage } from "../src/runner.js";
import { live } from "./e2e-scenario.js";

describe.skipIf(!live)("agy in the sandbox", () => {
  test("lists the gateway endpoints from the injected config", async () => {
    const config = parseConfig(`
version: 1
name: e2e
agents: [agy]
prompt: hi
mcp_servers:
  - { name: local, transport: stdio, command: node, args: [s.mjs] }
  - { name: remote, transport: sse, url: "https://example.com/sse" }
`);
    const plan = planGateway(config.mcp_servers);
    const volume = `tracecage-test-agy-${Date.now()}`;
    await ensureImage(agyAdapter);
    try {
      const result = await runSandbox({
        runId: `agy-${Date.now()}`,
        image: agyAdapter.image,
        workspace: import.meta.dir,
        command: ["agy", "mcp", "list"],
        auth: { volume, path: agyAdapter.authMountPath },
        files: agyAdapter.configFiles({
          config,
          gatewayEndpoints: plan.endpoints,
          workspaceDir: "/workspace",
        }),
        timeoutSeconds: 60,
      });
      expect(result.stdout).toMatch(/local\s+stdio\s+enabled\s+node .*gateway\.mjs stdio/);
      expect(result.stdout).toMatch(/remote\s+http\s+enabled\s+http:\/\/127\.0\.0\.1:4100/);
    } finally {
      Bun.spawnSync(["docker", "volume", "rm", "-f", volume]);
    }
  }, 600_000);
});
