import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { AGENT_IDS, ConfigError, loadConfig } from "@tracecage/core";
import { startDashboardServer } from "@tracecage/dashboard";
import { Command } from "commander";
import { SAMPLE_CONFIG } from "./sample-config.js";

const NOT_IMPLEMENTED = 2;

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
    .action((agent: string) => {
      console.error(`tracecage auth ${agent}: not implemented yet (see issues #5, #6, #10, #11)`);
      process.exitCode = NOT_IMPLEMENTED;
    });

  program
    .command("run")
    .description("Execute a scenario against one or more agents in Docker sandboxes")
    .option("--config <path>", "path to tracecage.yaml", "tracecage.yaml")
    .option("--agents <ids>", "comma-separated subset of agents to run")
    .action((options: { config: string; agents?: string }) => {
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
        console.log(
          `Scenario "${config.name}": agents=${agents.join(",")} workspace=${config.workspace}`,
        );
      } catch (error) {
        console.error(error instanceof ConfigError ? error.message : String(error));
        process.exitCode = 1;
        return;
      }
      console.error("runtime not implemented yet (see #3)");
      process.exitCode = NOT_IMPLEMENTED;
    });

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
    .description("Inspect post-run workspace changes for a run")
    .argument("<run-id>", "id of a recorded run")
    .action((runId: string) => {
      console.error(`tracecage diff ${runId}: not implemented yet (see issue #3)`);
      process.exitCode = NOT_IMPLEMENTED;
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
