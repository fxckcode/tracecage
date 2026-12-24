import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type AgentAdapter,
  type Docker,
  type DockerOptions,
  FileTraceSink,
  type McpInvocation,
  PROXY_ENV,
  type RunRecord,
  type TraceCageConfig,
  WORKSPACE_DIR,
  type WorkspaceDiff,
  dockerCli,
  exportOtlp,
  redact,
  runAuth,
  runSandbox,
} from "@tracecage/core";
import { EVENTS_FILE, GATEWAY_BUNDLE, buildGatewayBundle, planGateway } from "@tracecage/gateway";

const DOCKER_DIR = resolve(import.meta.dir, "../../../docker");

/** Builds the agent image (and its base) the first time it is needed. */
export async function ensureImage(adapter: AgentAdapter, docker: Docker = dockerCli) {
  if ((await docker(["image", "inspect", adapter.image])).exitCode === 0) return;
  for (const [tag, dir] of [
    ["tracecage/base", "base"],
    [adapter.image, adapter.dockerfile],
  ] as const) {
    const built = await docker(["build", "-t", tag, join(DOCKER_DIR, dir)], { inherit: true });
    if (built.exitCode !== 0) throw new Error(`failed to build image ${tag}`);
  }
}

export async function authAgent(adapter: AgentAdapter, docker: Docker = dockerCli) {
  await ensureImage(adapter, docker);
  return runAuth(
    {
      image: adapter.image,
      auth: { volume: adapter.authVolume, path: adapter.authMountPath },
      command: adapter.authCommand(),
    },
    docker,
  );
}

export interface RunOptions {
  /** Directory relative skill and plugin paths are resolved against. */
  configDir: string;
  sink?: FileTraceSink;
  docker?: Docker;
  signal?: AbortSignal;
  onOutput?: DockerOptions["onOutput"];
  /** Extra container environment variables. */
  env?: Record<string, string>;
  authVolume?: string;
  /** Store MCP payloads verbatim (debugging only). */
  unredacted?: boolean;
  onWarning?: (message: string) => void;
}

export interface RunOutcome {
  run: RunRecord;
  invocations: McpInvocation[];
  diff: WorkspaceDiff;
  runDir: string;
}

/**
 * Reads the gateway's event log. A process killed mid-write leaves a partial line, which
 * must not discard the events recorded before it.
 */
function readInvocations(path: string, warn: (message: string) => void): McpInvocation[] {
  if (!existsSync(path)) return [];
  const invocations: McpInvocation[] = [];
  let unreadable = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    try {
      invocations.push(JSON.parse(line));
    } catch {
      unreadable++;
    }
  }
  if (unreadable) warn(`skipped ${unreadable} unreadable MCP event line(s)`);
  return invocations;
}

export async function runAgent(
  config: TraceCageConfig,
  adapter: AgentAdapter,
  options: RunOptions,
): Promise<RunOutcome> {
  const docker = options.docker ?? dockerCli;
  const sink = options.sink ?? new FileTraceSink();
  const redaction = { ...config.redaction, disabled: options.unredacted };
  const warn = options.onWarning ?? ((message: string) => console.warn(`warning: ${message}`));
  const { mode, allow } = config.network;
  const plan = planGateway(
    config.mcp_servers,
    redaction,
    mode === "allowlist" ? PROXY_ENV : undefined,
  );
  const ctx = { config, gatewayEndpoints: plan.endpoints, workspaceDir: WORKSPACE_DIR };

  const extras = (kind: "skills" | "plugins", mountPath?: string) => {
    if (config[kind].length && !mountPath) {
      throw new Error(`${adapter.displayName} does not support ${kind}`);
    }
    return config[kind].map(({ name, path }) => {
      const from = resolve(options.configDir, path);
      if (!existsSync(from)) throw new Error(`${kind} "${name}": path not found: ${from}`);
      if (!/^[\w.-]+$/.test(name) || name.startsWith(".")) {
        throw new Error(`${kind} name must be a plain directory name: ${name}`);
      }
      return { from, to: `${mountPath}/${name}` };
    });
  };
  const copies = [
    ...extras("skills", adapter.skillsMountPath),
    ...extras("plugins", adapter.pluginsMountPath),
  ];

  await ensureImage(adapter, docker);
  const bundle = await buildGatewayBundle();
  const outputDir = mkdtempSync(join(tmpdir(), "tracecage-out-"));
  const run: RunRecord = {
    id: `${adapter.id}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
    agent: adapter.id,
    scenarioName: config.name,
    prompt: String(redact(config.prompt, redaction)),
    status: "running",
    startedAt: new Date().toISOString(),
    workspaceSrc: config.workspace,
  };
  sink.saveRun(run);

  // Events are copied out before the workspace diff, so they survive a later sandbox failure.
  let traced: McpInvocation[] | undefined;
  const persistInvocations = () => {
    if (traced) return traced;
    traced = readInvocations(join(outputDir, EVENTS_FILE), warn);
    for (const invocation of traced) sink.saveInvocation(run.id, invocation);
    return traced;
  };

  try {
    const result = await runSandbox(
      {
        runId: run.id,
        image: adapter.image,
        workspace: config.workspace,
        command: plan.wrap(adapter.runCommand(config.prompt, ctx)),
        auth: { volume: options.authVolume ?? adapter.authVolume, path: adapter.authMountPath },
        env: options.env,
        network: mode === "none" ? "none" : undefined,
        allowedHosts: mode === "allowlist" ? allow : undefined,
        runtime: config.runtime,
        files: [...adapter.configFiles(ctx), ...plan.files],
        copies: [{ from: bundle, to: GATEWAY_BUNDLE }, ...copies],
        cleanPaths: adapter.cleanPaths,
        timeoutSeconds: config.timeout_seconds,
        outputDir,
        onOutput: options.onOutput,
        signal: options.signal,
      },
      docker,
    );

    const invocations = persistInvocations();
    sink.saveDiff(run.id, result.diff);

    const called = invocations.some((i) => i.method === "tools/call");
    const failed = result.exitCode !== 0 || result.timedOut;
    run.status = failed
      ? "error"
      : config.mcp_servers.length && !called
        ? "no_mcp_called"
        : "success";
    run.exitCode = result.exitCode;
    run.finishedAt = new Date().toISOString();
    for (const destination of result.denied) warn(`egress blocked: ${destination}`);
    if (config.otel) {
      // Telemetry is optional: a failing collector must not fail the run.
      await exportOtlp(config.otel, run, invocations).catch((error: Error) => warn(error.message));
    }
    return { run, invocations, diff: result.diff, runDir: sink.runDir(run.id) };
  } catch (error) {
    run.status = "error";
    persistInvocations();
    throw error;
  } finally {
    run.finishedAt ??= new Date().toISOString();
    sink.saveRun(run);
    rmSync(outputDir, { recursive: true, force: true });
    rmSync(join(bundle, ".."), { recursive: true, force: true });
  }
}
