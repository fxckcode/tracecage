import { describe, expect, test } from "bun:test";
import { ConfigError, parseConfig } from "../src/index.js";

const VALID = `
version: 1
name: echo-smoke
agents: [claude, codex]
workspace: ./workspace
prompt: "Call the echo tool with 'hello'"
mcp_servers:
  - name: ref-stdio
    transport: stdio
    command: bun
    args: ["fixtures/echo.ts"]
  - name: ref-http
    transport: streamable_http
    url: http://localhost:8787/mcp
`;

describe("parseConfig", () => {
  test("parses a valid config with defaults", () => {
    const config = parseConfig(VALID);
    expect(config.name).toBe("echo-smoke");
    expect(config.agents).toEqual(["claude", "codex"]);
    expect(config.timeout_seconds).toBe(300);
    expect(config.mcp_servers).toHaveLength(2);
    expect(config.skills).toEqual([]);
  });

  test("rejects an unknown agent", () => {
    const bad = VALID.replace("codex", "bogus");
    expect(() => parseConfig(bad)).toThrow(ConfigError);
    try {
      parseConfig(bad);
    } catch (e) {
      expect((e as ConfigError).issues[0]).toContain("agents.1");
    }
  });

  test("rejects duplicate mcp server names", () => {
    const bad = VALID.replace("ref-http", "ref-stdio");
    expect(() => parseConfig(bad)).toThrow(/mcp_servers.*unique/);
  });

  test("rejects a missing prompt", () => {
    const bad = VALID.replace("prompt: \"Call the echo tool with 'hello'\"\n", "");
    try {
      parseConfig(bad);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).issues[0]).toContain("prompt");
    }
  });

  test("reports a line number for bad YAML", () => {
    try {
      parseConfig("version: 1\nname: [unclosed\n");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).toMatch(/line \d+/i);
    }
  });

  test("rejects unknown top-level keys", () => {
    expect(() => parseConfig(`${VALID}\nbogus: true\n`)).toThrow(ConfigError);
  });

  test("fills the nested redaction and network defaults", () => {
    const config = parseConfig(VALID);
    expect(config.redaction).toEqual({ keys: [], patterns: [] });
    expect(config.network).toEqual({ mode: "open", allow: [] });
  });

  test("keeps string maps and rejects non-string values", () => {
    const withEnv = VALID.replace("command: bun", "command: bun\n    env: { TOKEN: abc }");
    expect(parseConfig(withEnv).mcp_servers[0]).toMatchObject({ env: { TOKEN: "abc" } });
    expect(() => parseConfig(withEnv.replace("abc", "[1]"))).toThrow(/mcp_servers\.0\.env\.TOKEN/);
  });
});
