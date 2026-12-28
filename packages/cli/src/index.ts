import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  AGENT_IDS,
  type AgentId,
  ConfigError,
  type Run as StoredRun,
  type TraceStore,
  adapterFor,
  loadConfig,
  openTraceStore,
  removeTrace,
  resolveTraceCageHome,
  summarizeInvocations,
  traceRunArtifactDir,
} from "@tracecage/core";
import { startDashboardServer } from "@tracecage/dashboard";
import { Command } from "commander";
import pkg from "../package.json" with { type: "json" };
import { printComparison, runBatch } from "./batch.js";
import { readRunDiff } from "./diff-command.js";
import { runQa } from "./qa-command.js";
import { failure } from "./qa/errors.js";
import { bridgeQa, serveQa } from "./qa/transport.js";
import { authAgent, runAgent } from "./runner.js";
import { SAMPLE_CONFIG, SAMPLE_SERVER } from "./sample-config.js";

const QA_FLAGS = [
  "root",
  "profile",
  "tools",
  "agent",
  "kind",
  "artifact",
  "skill",
  "fixture",
  "marker",
].map((flag) => [flag, `TRACECAGE_QA_${flag.toUpperCase()}`] as const);

export interface CreateProgramOptions {
  /** Environment used for tracecage state resolution; tests supply an isolated home. */
  env?: NodeJS.ProcessEnv;
  /** Test seam for the exact-id confirmation prompt. */
  confirmRemoval?: (runId: string) => Promise<boolean>;
}

async function confirmRemovalInteractively(runId: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.error(
      "Interactive confirmation is unavailable on this input stream; rerun with --yes to confirm deletion explicitly.",
    );
    return false;
  }
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await readline.question(`Type the run id "${runId}" to delete it: `);
    return answer.trim() === runId;
  } finally {
    readline.close();
  }
}

function timestamp(ms: number | null): string {
  return ms === null ? "-" : new Date(ms).toISOString();
}

/** Prints the data a user is about to delete before any confirmation is requested. */
function printRemovalPreview(store: TraceStore, run: StoredRun, artifactDir: string): void {
  const summary = store.getRunSummary(run.id);
  const diff = store.getDiff(run.id);
  console.log(`Run ${run.id}`);
  console.log(`  agent: ${run.agent}`);
  console.log(`  scenario: ${run.scenarioName}`);
  console.log(`  status: ${run.status}${run.exitCode === null ? "" : ` (exit ${run.exitCode})`}`);
  console.log(`  started: ${timestamp(run.startedAt)}`);
  console.log(`  finished: ${timestamp(run.finishedAt)}`);
  if (run.batchId) console.log(`  batch: ${run.batchId} (other members are preserved)`);
  const errors = summary.protocolErrorCount + summary.failedToolCallCount;
  console.log(`  invocations: ${summary.protocolRequestCount} (${errors} errors)`);
  console.log(
    diff
      ? `  workspace diff: +${diff.filesAdded} ~${diff.filesModified} -${diff.filesDeleted}`
      : "  workspace diff: none recorded",
  );
  console.log(`  artifacts: ${artifactDir}`);
  console.log(
    "\nThis deletes the local SQLite rows and artifact files shown above. Auth volumes, " +
      "the source workspace, other batch members and remote systems are not touched.",
  );
}

export function createProgram(programOptions: CreateProgramOptions = {}): Command {
  const program = new Command();

  program
    .name("tracecage")
    .description("Local Docker QA lab for testing MCPs, skills, and plugins across CLI agents")
    .version(pkg.version);

  program
    .command("init")
    .description("Scaffold a sample tracecage.yaml scenario and its workspace")
    .option("--force", "overwrite an existing tracecage.yaml")
    .option("--path <dir>", "directory to write tracecage.yaml into", ".")
    .action((options: { force?: boolean; path: string }) => {
      const target = resolve(options.path, "tracecage.yaml");
      if (existsSync(target) && !options.force) {
        console.error(`tracecage.yaml already exists at ${target} (use --force to overwrite)`);
        process.exitCode = 1;
        return;
      }
      // The sample names a workspace and a server inside it; keep a server the user already has.
      const server = resolve(options.path, "workspace", "echo-server.mjs");
      mkdirSync(dirname(server), { recursive: true });
      writeFileSync(target, SAMPLE_CONFIG);
      console.log(`Wrote ${target}`);
      if (!existsSync(server)) {
        writeFileSync(server, SAMPLE_SERVER);
        console.log(`Wrote ${server}`);
      }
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
                "TRACECAGE_HOME. Use test accounts only and remove the run afterwards with " +
                "tracecage remove <run-id>.",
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

  /** `qa-json` and `mcp` read TRACECAGE_QA_* variables; a flag replaces its variable. */
  const scoped = (command: Command) => {
    for (const [flag, variable] of QA_FLAGS) {
      command.option(`--${flag} <value>`, `same as ${variable}`);
    }
    return command;
  };
  const scopeEnv = (options: Record<string, unknown>) => {
    const env = { ...(programOptions.env ?? process.env) };
    for (const [flag, variable] of QA_FLAGS) {
      const value = options[flag];
      if (typeof value === "string") env[variable] = value;
    }
    return env;
  };
  scoped(program.command("mcp"))
    .description("Serve scoped QA tools on stdio")
    .action(async (options: Record<string, unknown>) => {
      try {
        await serveQa(scopeEnv(options));
      } catch (error) {
        console.error(failure(error).code);
        process.exitCode = 1;
      }
    });
  scoped(program.command("qa-json"))
    .option("--validate", "Preview without starting Docker")
    .description("Read a scoped QA plan from stdin; exits 1 unless the verdict is pass")
    .action(async (options: { validate?: boolean } & Record<string, unknown>) => {
      const result = await bridgeQa(scopeEnv(options), !!options.validate).catch(failure);
      console.log(JSON.stringify(result));
      // Anything but a pass fails the command, so that CI cannot go green on it.
      const report = "report" in result ? (result.report as { verdict?: string }) : undefined;
      if (!result.ok || (report && report.verdict !== "pass")) process.exitCode = 1;
    });
  program
    .command("qa")
    .description("Test a local stdio MCP server in a disposable offline sandbox, without an agent")
    .requiredOption("--root <dir>", "project root you authorize; it holds tracecage.qa.yaml")
    .requiredOption("--profile <name>", "test profile from tracecage.qa.yaml")
    .option(
      "--input <file>",
      'JSON steps {"steps":[{"tool":"name","args":{}}]}, max 64 KiB; "-" reads stdin',
    )
    .action(async (options: { root: string; profile: string; input?: string }) => {
      const abort = new AbortController();
      const interrupt = () => abort.abort();
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", interrupt);
      try {
        const { report, failed } = await runQa({
          ...options,
          signal: abort.signal,
          env: programOptions.env,
        });
        console.log(JSON.stringify(report, null, 2));
        if (failed) process.exitCode = 1;
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      } finally {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
      }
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
    .command("remove")
    .description("Preview and remove one local trace and its artifacts")
    .argument("<run-id>", "id of a finished recorded run")
    .option("--yes", "confirm deletion explicitly without an interactive prompt")
    .action(async (runId: string, commandOptions: { yes?: boolean }) => {
      const home = resolveTraceCageHome(programOptions.env);
      let store: TraceStore | undefined;
      try {
        const artifactDir = traceRunArtifactDir(home, runId);
        store = openTraceStore({ home });
        const run = store.getRun(runId);
        if (!run) throw new Error(`Trace not found: ${runId}`);
        if (run.status === "running") {
          throw new Error(
            `Refusing to remove active run ${runId}; wait for it to finish or stop it first`,
          );
        }

        printRemovalPreview(store, run, artifactDir);
        const confirmed = commandOptions.yes
          ? true
          : await (programOptions.confirmRemoval ?? confirmRemovalInteractively)(runId);
        if (!confirmed) {
          console.error("Aborted; trace was not removed.");
          process.exitCode = 1;
          return;
        }

        const result = removeTrace({ store, home, runId });
        if (result.failures.length) {
          console.error(`Partial removal of trace ${runId}:`);
          for (const failure of result.failures) {
            console.error(`- ${failure.target}: ${failure.message}`);
          }
          console.error("Fix the cause and rerun the same command; removal is safe to retry.");
          process.exitCode = 1;
          return;
        }
        console.log(`Removed trace ${runId}`);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      } finally {
        store?.close();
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
