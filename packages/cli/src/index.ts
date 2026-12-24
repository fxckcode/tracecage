import { existsSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  AGENT_IDS,
  type AgentId,
  ConfigError,
  adapterFor,
  loadConfig,
  summarizeInvocations,
} from "@tracecage/core";
import { startDashboardServer } from "@tracecage/dashboard";
import { Command } from "commander";
import { printComparison, runBatch } from "./batch.js";
import { readRunDiff } from "./diff-command.js";
import { authAgent, runAgent } from "./runner.js";
import { SAMPLE_CONFIG } from "./sample-config.js";

export function createProgram(): Command {
  const program = new Command();

  program
    .name("tracecage")
    .description("Local Docker QA lab for testing MCPs, skills, and plugins across CLI agents")
    .version("0.0.0");

  program
    .command("init")
    .description("Scaffold a sample tracecage.yaml scenario config")
    .option("--force", "overwrite an existing tracecage.yaml")
    .option("--path <dir>", "directory to write tracecage.yaml into", ".")
    .action((options: { force?: boolean; path: string }) => {
      const target = resolve(options.path, "tracecage.yaml");
      if (existsSync(target) && !options.force) {
        console.error(`tracecage.yaml already exists at ${target} (use --force to overwrite)`);
        process.exitCode = 1;
        return;
      }
      writeFileSync(target, SAMPLE_CONFIG);
      console.log(`Wrote ${target}`);
    });

  program
    .command("auth")
    .description("Authenticate an agent inside its isolated Docker volume")
    .argument("<agent>", `agent id (${AGENT_IDS.join("|")})`)
    .action(async (agent: string) => {
      try {
        process.exitCode = await authAgent(adapterFor(agent));
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });

  program
    .command("run")
    .description("Execute a scenario against one or more agents in Docker sandboxes")
    .option("--config <path>", "path to tracecage.yaml", "tracecage.yaml")
    .option("--agents <ids>", "comma-separated subset of agents to run")
    .option("--unredacted", "DEBUG ONLY: store MCP arguments and responses without redaction")
    .option("--concurrency <n>", "max agents running at once when running several", "1")
    .action(
      async (options: {
        config: string;
        agents?: string;
        unredacted?: boolean;
        concurrency: string;
      }) => {
        const abort = new AbortController();
        const interrupt = () => abort.abort();
        process.once("SIGINT", interrupt);
        process.once("SIGTERM", interrupt);
        try {
          const config = loadConfig(options.config);
          const agents = options.agents
            ? options.agents.split(",").map((a) => a.trim())
            : config.agents;
          for (const agent of agents) {
            if (!AGENT_IDS.includes(agent as (typeof AGENT_IDS)[number])) {
              throw new ConfigError(
                `Unknown agent "${agent}" in --agents (expected one of: ${AGENT_IDS.join(", ")})`,
              );
            }
            if (!config.agents.includes(agent as (typeof AGENT_IDS)[number])) {
              throw new ConfigError(
                `Agent "${agent}" is not in this scenario's agents (${config.agents.join(", ")})`,
              );
            }
          }
          const adapters = agents.map(adapterFor);
          if (!statSync(config.workspace, { throwIfNoEntry: false })?.isDirectory()) {
            throw new ConfigError(`workspace is not a directory: ${config.workspace}`);
          }
          const configDir = dirname(resolve(options.config));
          if (options.unredacted) {
            console.warn(
              "WARNING: --unredacted stores credentials and payloads in plain text under " +
                "TRACECAGE_HOME. Use test accounts only and delete the run afterwards.",
            );
          }
          if (adapters.length > 1) {
            const result = await runBatch(config, agents as AgentId[], {
              configDir,
              signal: abort.signal,
              unredacted: options.unredacted,
              concurrency: Number(options.concurrency) || 1,
              onOutput: (stream, chunk) => process[stream].write(chunk),
            });
            printComparison(result);
            if (result.members.some((m) => m.run.status === "error")) process.exitCode = 1;
          } else {
            for (const adapter of adapters) {
              const { run, invocations, diff, runDir } = await runAgent(config, adapter, {
                configDir,
                signal: abort.signal,
                unredacted: options.unredacted,
                onOutput: (stream, chunk) => process[stream].write(chunk),
              });
              const summary = summarizeInvocations(invocations);
              console.log(
                `\n${adapter.id}: ${run.status} (exit ${run.exitCode}), ${summary.toolCallCount} tool calls, ` +
                  `${summary.failedToolCallCount} failed, files +${diff.filesAdded} ~${diff.filesModified} -${diff.filesDeleted}\n${runDir}`,
              );
              if (run.status !== "success") process.exitCode = 1;
            }
          }
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
          process.exitCode = 1;
        } finally {
          process.off("SIGINT", interrupt);
          process.off("SIGTERM", interrupt);
        }
      },
    );

  program
    .command("dashboard")
    .description("Launch the local observability UI")
    .option("--port <port>", "port to listen on", "4319")
    .option("--host <host>", "host to bind", "127.0.0.1")
    .action((options: { port: string; host: string }) => {
      const server = startDashboardServer({
        port: Number(options.port),
        host: options.host,
      });
      console.log(`TraceCage dashboard listening at ${server.url}`);
      process.on("SIGINT", () => {
        server.stop();
        process.exit(0);
      });
    });

  program
    .command("diff")
    .description("Show stored workspace changes for a recorded run (no Docker required)")
    .argument("<run-id>", "id of a recorded run")
    .action((runId: string) => {
      try {
        console.log(readRunDiff(runId));
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });

  program
    .command("doctor")
    .description("Verify Docker daemon and local prerequisites")
    .action(async () => {
      const results: { check: string; ok: boolean; detail: string }[] = [];

      results.push({ check: "bun", ok: true, detail: Bun.version });

      const docker = Bun.spawnSync(["docker", "version", "--format", "{{.Server.Version}}"]);
      const dockerVersion = docker.stdout.toString().trim();
      results.push({
        check: "docker daemon",
        ok: docker.exitCode === 0,
        detail:
          docker.exitCode === 0
            ? `server ${dockerVersion}`
            : "docker version failed — is the daemon running?",
      });

      for (const r of results) {
        console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.check.padEnd(16)} ${r.detail}`);
      }
      if (results.some((r) => !r.ok)) process.exitCode = 1;
    });

  return program;
}

if (import.meta.main) {
  await createProgram().parseAsync(process.argv);
}
