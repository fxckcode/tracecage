import { describe, expect, test } from "bun:test";
import { ADAPTERS, AGENT_IDS, type AdapterContext, adapterFor, parseConfig } from "../src/index.js";

const ctx: AdapterContext = {
  config: parseConfig("version: 1\nname: n\nagents: [agy]\nprompt: -dash"),
  workspaceDir: "/workspace",
  gatewayEndpoints: [
    { name: "a", transport: "stdio", command: "node", args: ["gw"] },
    { name: "b", transport: "streamable_http", url: "http://127.0.0.1:4100/b/mcp" },
  ],
};

describe("adapters", () => {
  test("every agent points its MCP config at both gateway endpoints", () => {
    for (const id of AGENT_IDS) {
      const content = adapterFor(id)
        .configFiles(ctx)
        .map((f) => f.content)
        .join();
      expect(content).toContain("gw");
      expect(content).toContain("http://127.0.0.1:4100/b/mcp");
    }
  });

  test("each agent has its own auth volume", () => {
    const volumes = Object.values(ADAPTERS).map((a) => a.authVolume);
    expect(new Set(volumes).size).toBe(AGENT_IDS.length);
  });

  test("a prompt starting with a dash is never parsed as a flag", () => {
    for (const id of AGENT_IDS) {
      const command = adapterFor(id).runCommand("-dash", ctx);
      const at = command.findIndex((part) => part.endsWith("-dash"));
      expect(command[at] === "--print=-dash" || command[at - 1] === "--").toBe(true);
    }
  });
});
