/**
 * Adapter contract test suite (issue #18). Call `defineAdapterContract(adapter)` once per
 * agent adapter — it registers `describe("adapter contract: <id>")` blocks covering the
 * static guarantees every adapter must keep (image/volume naming, generated config files,
 * non-interactive commands, absolute in-container paths) plus, when `runAgent` is given,
 * a dynamic pass through the real runner with an injected fake `docker` that asserts the
 * sandbox isolation holds (named volumes only, no docker.sock, workspace copy, gateway
 * bundle injected, events persisted).
 *
 * `dockerTests: true` additionally registers the Docker-gated live scenario — provide
 * `liveScenario` to give it something to run; it is skipped unless
 * `TRACECAGE_DOCKER_TESTS=1` is set.
 */
import { describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import type {
  AdapterContext,
  AgentAdapter,
  Docker,
  GatewayEndpoint,
  McpInvocation,
  McpServerConfig,
  RunRecord,
  TraceCageConfig,
  TraceSink,
} from "../src/index.js";
import { AGENT_IDS, WORKSPACE_DIR, loadConfig, openTraceStore } from "../src/index.js";
import { SqliteTraceSink } from "../src/storage/sink.js";

const ROOT = resolve(import.meta.dir, "../../..");
const FIXTURE_YAML = join(ROOT, "fixtures", "tracecage.yaml");
const FIXTURE_WORKSPACE = join(ROOT, "fixtures", "workspace");
const DOCKER_DIR = join(ROOT, "docker");
const DOCKER_LIVE = process.env.TRACECAGE_DOCKER_TESTS === "1";

/** What the runner produces; structurally matches `RunOutcome` from packages/cli. */
export interface ContractRunOutcome {
  run: RunRecord;
  invocations: McpInvocation[];
}

export type RunAgentLike = (
  config: TraceCageConfig,
  adapter: AgentAdapter,
  options: {
    configDir: string;
    docker?: Docker;
    sink?: TraceSink;
    authVolume?: string;
    env?: Record<string, string>;
    onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  },
) => Promise<ContractRunOutcome>;

export interface AdapterContractOptions {
  /** The real runner (packages/cli `runAgent`) — enables the fake-docker dynamic checks. */
  runAgent?: RunAgentLike;
  /** Register the Docker-gated live scenario (also requires TRACECAGE_DOCKER_TESTS=1). */
  dockerTests?: boolean;
  /** Real-Docker scenario to run when dockerTests and the env gate are both on. */
  liveScenario?: (adapter: AgentAdapter) => Promise<void>;
  /** Gateway endpoint planner; falls back to synthesized endpoints with the same shapes. */
  planGateway?: (servers: McpServerConfig[]) => { endpoints: GatewayEndpoint[] };
}

function defaultEndpoints(servers: McpServerConfig[]): GatewayEndpoint[] {
  return servers.map((server) =>
    server.transport === "stdio"
      ? {
          name: server.name,
          transport: "stdio" as const,
          command: "node",
          args: ["/tracecage/bin/gateway.mjs", "stdio", "/tracecage/bin/config.json", server.name],
        }
      : {
          name: server.name,
          transport: server.transport,
          url: `http://127.0.0.1:4100/${server.name}/mcp`,
        },
  );
}

function isAbsContainerPath(path: string): boolean {
  return posix.isAbsolute(path) && !path.split("/").includes("..") && path !== "/";
}

function parseByExtension(path: string, content: string): unknown {
  if (path.endsWith(".json")) return JSON.parse(content);
  if (path.endsWith(".toml")) return Bun.TOML.parse(content);
  if (path.endsWith(".yaml") || path.endsWith(".yml")) return parseYaml(content);
  return content;
}

/** Slashes-normalized absolute path so host-path checks work on Windows and POSIX. */
function hostPath(path: string): string {
  return path.replaceAll(sep, "/").replaceAll("\\", "/");
}

function hashTree(dir: string): Map<string, string> {
  const hashes = new Map<string, string>();
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else hashes.set(full, Bun.hash(readFileSync(full)).toString(16));
    }
  };
  walk(dir);
  return hashes;
}

const DIFF_MARKER = "---tracecage-patch---\n";

/**
 * Fake docker that plays the runSandbox lifecycle and records every argv.
 * `docker cp <agent>:/tracecage/out/. <outputDir>` writes one recorded invocation.
 */
function fakeDocker(agentExit = 0): {
  docker: Docker;
  calls: string[][];
  injectTrees: Record<string, string>[];
  invocations: McpInvocation[];
} {
  const calls: string[][] = [];
  const injectTrees: Record<string, string>[] = [];
  const invocations: McpInvocation[] = [];
  const docker: Docker = async (args, options) => {
    calls.push([...args]);
    const [first, second, third] = args;
    if (first === "cp" && second && second.includes(":/tracecage/out") && third) {
      const events = `${invocations.map((i) => JSON.stringify(i)).join("\n")}\n`;
      writeFileSync(join(third, "mcp-events.jsonl"), events);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (first === "cp" && third && third.includes(":/tracecage/inject") && second) {
      const tree: Record<string, string> = {};
      const root = second.replace(/\/\.$/, "");
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const full = join(dir, name);
          if (statSync(full).isDirectory()) walk(full);
          else tree[full.slice(root.length).replaceAll(sep, "/")] = readFileSync(full, "utf8");
        }
      };
      walk(root);
      injectTrees.push(tree);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (first === "start" && second === "-a" && third?.startsWith("tracecage-run-")) {
      options?.onOutput?.("stdout", "contract fake agent output\n");
      return { exitCode: agentExit, stdout: "contract fake agent output\n", stderr: "" };
    }
    if (first === "run" && second === "--name" && third?.startsWith("tracecage-diff-")) {
      const patch = [
        "diff --git a/contract.txt b/contract.txt",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/contract.txt",
        "@@ -0,0 +1 @@",
        "+contract",
        "",
      ].join("\n");
      return { exitCode: 0, stdout: `\n${DIFF_MARKER}${patch}`, stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { docker, calls, injectTrees, invocations };
}

export function defineAdapterContract(
  adapter: AgentAdapter,
  options: AdapterContractOptions = {},
): void {
  const config = loadConfig(FIXTURE_YAML);
  const configDir = dirname(FIXTURE_YAML);
  const endpoints = options.planGateway
    ? options.planGateway(config.mcp_servers).endpoints
    : defaultEndpoints(config.mcp_servers);
  const ctx: AdapterContext = { config, gatewayEndpoints: endpoints, workspaceDir: WORKSPACE_DIR };

  describe(`adapter contract: ${adapter.id}`, () => {
    describe("static", () => {
      test("is registered and follows image/volume naming conventions", () => {
        expect(AGENT_IDS).toContain(adapter.id);
        expect(adapter.image).toMatch(new RegExp(`^tracecage/${adapter.id}:`));
        expect(adapter.authVolume).toBe(`tracecage-auth-${adapter.id}`);
        expect(statSync(join(DOCKER_DIR, adapter.dockerfile)).isDirectory()).toBe(true);
      });

      test("in-container paths are absolute and normalized", () => {
        expect(isAbsContainerPath(adapter.authMountPath)).toBe(true);
        expect(adapter.authMountPath.startsWith("/root")).toBe(false);
        for (const path of [adapter.skillsMountPath, adapter.pluginsMountPath]) {
          if (path !== undefined) expect(isAbsContainerPath(path)).toBe(true);
        }
        for (const path of adapter.cleanPaths ?? []) {
          expect(isAbsContainerPath(path)).toBe(true);
        }
      });

      test("configFiles targets absolute paths, parses, and references every endpoint", () => {
        const files = adapter.configFiles(ctx);
        expect(files.length).toBeGreaterThan(0);
        const contents: string[] = [];
        for (const file of files) {
          expect(isAbsContainerPath(file.path), file.path).toBe(true);
          expect(() => parseByExtension(file.path, file.content)).not.toThrow();
          contents.push(file.content);
        }
        const joined = contents.join("\n");
        for (const endpoint of endpoints) {
          expect(joined).toContain(endpoint.name);
        }
      });

      test("configFiles contain no host-specific paths", () => {
        const forbidden = [
          hostPath(homedir()),
          hostPath(FIXTURE_WORKSPACE),
          hostPath(configDir),
          hostPath(config.workspace),
        ].filter((p) => p.length > 1);
        for (const file of adapter.configFiles(ctx)) {
          for (const bad of forbidden) {
            expect(file.content, `${file.path} leaks host path ${bad}`).not.toContain(bad);
          }
        }
      });

      test("runCommand is non-interactive and passes the prompt as one argv", () => {
        const prompt = "CONTRACT_PROMPT_9f3c";
        const argv = adapter.runCommand(prompt, ctx);
        expect(argv.length).toBeGreaterThan(0);
        // Exactly one argv element carries the prompt (verbatim or as --flag=<prompt>).
        const carrying = argv.filter((a) => a.includes(prompt));
        expect(carrying.length).toBe(1);
        expect(carrying[0] === prompt || carrying[0]?.endsWith(`=${prompt}`)).toBe(true);
        for (const arg of argv) {
          expect(["-i", "-it", "--interactive", "-t", "--tty"]).not.toContain(arg);
        }
      });

      test("authCommand is non-empty", () => {
        const command = adapter.authCommand();
        expect(command.length).toBeGreaterThan(0);
        for (const arg of command) expect(arg.length).toBeGreaterThan(0);
      });
    });

    describe("fake-docker dynamic", () => {
      const it = options.runAgent ? test : test.skip;

      it("runs through the sandbox with named volumes only and persists events", async () => {
        const runAgent = options.runAgent;
        if (!runAgent) return;

        const wsCopy = mkdtempSync(join(tmpdir(), `tracecage-contract-ws-${adapter.id}-`));
        const home = mkdtempSync(join(tmpdir(), `tracecage-contract-home-${adapter.id}-`));
        const fixtureBefore = hashTree(FIXTURE_WORKSPACE);
        try {
          cpSync(FIXTURE_WORKSPACE, wsCopy, { recursive: true });
          const runConfig = { ...config, workspace: wsCopy };
          const store = openTraceStore({ home });
          const { docker, calls, injectTrees, invocations } = fakeDocker();
          invocations.push({
            serverName: "ref-stdio",
            transport: "stdio",
            method: "tools/call",
            toolName: "echo",
            latencyMs: 1,
            status: "ok",
            errorClass: null,
            createdAt: new Date().toISOString(),
          });
          try {
            const { run } = await runAgent(runConfig, adapter, {
              configDir,
              docker,
              sink: new SqliteTraceSink(store),
            });

            const joined = calls.flat().join("\n");
            expect(joined).not.toContain("docker.sock");
            expect(joined).not.toContain(hostPath(homedir()));

            // Every -v mount source is a named volume, never a host path.
            for (const argv of calls) {
              for (let i = 0; i < argv.length; i++) {
                if (argv[i] === "-v" || argv[i] === "--volume") {
                  const source = (argv[i + 1] ?? "").split(":")[0] ?? "";
                  expect(source).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
                }
              }
            }

            // The agent container mounts the adapter's own auth volume.
            const agentCreate = calls.find(
              (c) => c[0] === "create" && c.some((a) => a.startsWith("tracecage-run-")),
            );
            expect(agentCreate).toBeDefined();
            expect(agentCreate?.join(" ")).toContain(
              `${adapter.authVolume}:${adapter.authMountPath}`,
            );

            // Workspace is docker-copied from the per-run copy, not the host fixture.
            const wsCps = calls.filter((c) => c[0] === "cp" && c[2]?.startsWith("tracecage-seed-"));
            expect(wsCps.length).toBeGreaterThan(0);
            for (const cp of wsCps) {
              const source = (cp[1] ?? "").replace(/\/\.$/, "");
              expect(hostPath(source)).toBe(hostPath(wsCopy));
              expect(hostPath(source)).not.toBe(hostPath(FIXTURE_WORKSPACE));
            }

            // The gateway bundle and every generated config file were staged for injection.
            expect(injectTrees.length).toBeGreaterThan(0);
            const tree = injectTrees[0] ?? {};
            expect(tree["/tracecage/bin/gateway.mjs"]).toBeDefined();
            for (const file of adapter.configFiles(ctx)) {
              expect(tree[file.path], `injected ${file.path}`).toBeDefined();
            }

            // Recorded gateway events landed in SQLite under this run's id.
            const stored = store.getRun(run.id);
            expect(stored?.status).toBe("success");
            expect(store.listInvocations(run.id).map((i) => i.toolName)).toContain("echo");
          } finally {
            store.close();
          }

          // The host fixture workspace is byte-for-byte unchanged.
          expect(hashTree(FIXTURE_WORKSPACE)).toEqual(fixtureBefore);
        } finally {
          rmSync(wsCopy, { recursive: true, force: true });
          rmSync(home, { recursive: true, force: true });
        }
      }, 60_000);
    });

    describe.skipIf(!(options.dockerTests && DOCKER_LIVE && options.liveScenario))(
      "real gateway e2e",
      () => {
        test("traces both transports through Docker", async () => {
          await options.liveScenario?.(adapter);
        }, 600_000);
      },
    );
  });
}
