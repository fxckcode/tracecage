import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type AgentAdapter,
  CompositeTraceSink,
  type Docker,
  type DockerOptions,
  FileTraceSink,
  type McpInvocation,
  PROXY_ENV,
  type RedactionOptions,
  type RunRecord,
  SqliteTraceSink,
  type TraceCageConfig,
  type TraceSink,
  WORKSPACE_DIR,
  type WorkspaceDiff,
  dockerCli,
  exportOtlp,
  openTraceStore,
  redact,
  resolveBundleMounts,
  runAuth,
  runSandbox,
  traceHome,
} from "@tracecage/core";
import { EVENTS_FILE, GATEWAY_BUNDLE, buildGatewayBundle, planGateway } from "@tracecage/gateway";

const DOCKER_DIR = resolve(import.meta.dir, "../../../docker");

export interface BuildImageOptions {
  /** Override the tag for the built agent image (defaults to `adapter.image`). */
  image?: string;
  /** Override the base image tag passed as `BASE_IMAGE` (defaults to `tracecage/base`). */
  baseImage?: string;
  /** Skip rebuilding the base image when the caller already built `baseImage`. */
  skipBase?: boolean;
}

/** Builds the base image (unless skipped) and the agent image from `docker/`. */
export async function buildAdapterImage(
  adapter: AgentAdapter,
  options: BuildImageOptions = {},
  docker: Docker = dockerCli,
): Promise<string> {
  const baseImage = options.baseImage ?? "tracecage/base";
  const image = options.image ?? adapter.image;
  if (!options.skipBase) {
    const base = await docker(["build", "-t", baseImage, join(DOCKER_DIR, "base")], {
      inherit: true,
    });
    if (base.exitCode !== 0) throw new Error(`failed to build image ${baseImage}`);
  }
  const built = await docker(
    [
      "build",
      "-t",
      image,
      "--build-arg",
      `BASE_IMAGE=${baseImage}`,
      join(DOCKER_DIR, adapter.dockerfile),
    ],
    { inherit: true },
  );
  if (built.exitCode !== 0) throw new Error(`failed to build image ${image}`);
  return image;
}

/** Builds the agent image (and its base) the first time it is needed. */
export async function ensureImage(adapter: AgentAdapter, docker: Docker = dockerCli) {
  if ((await docker(["image", "inspect", adapter.image])).exitCode === 0) return;
  await buildAdapterImage(adapter, {}, docker);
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
  /** Groups this run with sibling agent runs launched together. */
  batchId?: string;
  /** Called once the run is recorded, so a caller can reuse it if the run later throws. */
  onRun?: (run: RunRecord) => void;
  sink?: TraceSink;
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

/** File run-artifacts + SQLite, the same sinks `tracecage dashboard` reads. */
export function defaultTraceSink(): TraceSink {
  return new CompositeTraceSink([new FileTraceSink(), new SqliteTraceSink(openTraceStore())]);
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

/**
 * Persists agent output one complete line at a time, so a credential split across two
 * chunks is still masked. `flush` stores whatever is left without a trailing newline.
 */
function redactedOutput(
  options: RedactionOptions,
  save: (stream: "stdout" | "stderr", message: string) => void,
) {
  const pending = { stdout: "", stderr: "" };
  const emit = (stream: "stdout" | "stderr", text: string) => {
    if (text)
      save(stream, String(redact(text, { ...options, maxBytes: Number.POSITIVE_INFINITY })));
  };
  return {
    write(stream: "stdout" | "stderr", chunk: string) {
      const text = pending[stream] + chunk;
      const end = text.lastIndexOf("\n") + 1;
      pending[stream] = text.slice(end);
      emit(stream, text.slice(0, end));
    },
    flush() {
      for (const stream of ["stdout", "stderr"] as const) {
        emit(stream, pending[stream]);
        pending[stream] = "";
      }
    },
  };
}

export async function runAgent(
  config: TraceCageConfig,
  adapter: AgentAdapter,
  options: RunOptions,
): Promise<RunOutcome> {
  const docker = options.docker ?? dockerCli;
  const sink = options.sink ?? defaultTraceSink();
  const redaction = { ...config.redaction, disabled: options.unredacted };
  const warn = options.onWarning ?? ((message: string) => console.warn(`warning: ${message}`));
  const { mode, allow } = config.network;
  const plan = planGateway(
    config.mcp_servers,
    redaction,
    mode === "allowlist" ? PROXY_ENV : undefined,
  );
  const ctx = { config, gatewayEndpoints: plan.endpoints, workspaceDir: WORKSPACE_DIR };

  const copies = resolveBundleMounts(config, adapter, options.configDir);

  await ensureImage(adapter, docker);
  const bundle = await buildGatewayBundle();
  const outputDir = mkdtempSync(join(tmpdir(), "tracecage-out-"));
  const run: RunRecord = {
    id: `${adapter.id}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
    batchId: options.batchId,
    agent: adapter.id,
    scenarioName: config.name,
    prompt: String(redact(config.prompt, redaction)),
    status: "running",
    startedAt: new Date().toISOString(),
    workspaceSrc: config.workspace,
  };
  sink.saveRun(run);
  options.onRun?.(run);

  const configured = config.mcp_servers.flatMap((server) =>
    Object.values((server.transport === "stdio" ? server.env : server.headers) ?? {}),
  );
  const output = redactedOutput({ ...redaction, secrets: configured }, (type, message) =>
    sink.saveEvent?.(run.id, { type, message }),
  );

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
        onOutput: (stream, chunk) => {
          options.onOutput?.(stream, chunk);
          output.write(stream, chunk);
        },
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
    return {
      run,
      invocations,
      diff: result.diff,
      runDir: sink.runDir?.(run.id) ?? join(traceHome(), "runs", run.id),
    };
  } catch (error) {
    run.status = "error";
    run.errorMessage = String(redact(error instanceof Error ? error.message : error, redaction));
    persistInvocations();
    throw error;
  } finally {
    output.flush();
    run.finishedAt ??= new Date().toISOString();
    sink.saveRun(run);
    rmSync(outputDir, { recursive: true, force: true });
    rmSync(join(bundle, ".."), { recursive: true, force: true });
  }
}
