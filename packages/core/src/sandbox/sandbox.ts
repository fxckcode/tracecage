import { cpSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import type { GeneratedFile } from "../adapter.js";
import { DIFF_SCRIPT, type WorkspaceDiff, parseDiffOutput } from "./diff.js";
import { type Docker, type DockerOptions, dockerCli, dockerOk } from "./docker.js";
import { type Egress, PROXY_ENV, startEgress } from "./egress.js";

export const WORKSPACE_DIR = "/workspace";
export const OUTPUT_DIR = "/tracecage/out";
const INJECT_DIR = "/tracecage/inject";

/** A named Docker volume. Host paths are rejected by construction. */
export interface VolumeMount {
  volume: string;
  path: string;
}

export interface SandboxSpec {
  runId: string;
  image: string;
  /** Host directory copied into the sandbox. It is only ever read. */
  workspace: string;
  command: string[];
  auth?: VolumeMount;
  env?: Record<string, string>;
  /** Files written inside the container before the command starts. */
  files?: GeneratedFile[];
  /** Host files or directories copied (not mounted) to in-container paths. */
  copies?: { from: string; to: string }[];
  /** In-container paths removed first, so state in a persisted volume does not accumulate. */
  cleanPaths?: string[];
  timeoutSeconds: number;
  network?: string;
  /** Resolve `host.docker.internal`, so the sandbox can reach a server running on the host. */
  hostAccess?: boolean;
  /** Restrict egress to these `host[:port]` entries. Takes precedence over `network`. */
  allowedHosts?: string[];
  /** OCI runtime override, e.g. a microVM runtime. */
  runtime?: string;
  /** Host directory that receives the contents of {@link OUTPUT_DIR}. */
  outputDir?: string;
  /** Called after {@link outputDir} is refreshed while the command is still running. */
  onPoll?: () => void;
  /** How often {@link outputDir} is refreshed for {@link onPoll}. Defaults to 1 second. */
  pollIntervalMs?: number;
  onOutput?: DockerOptions["onOutput"];
  /** Aborting stops the container and still tears everything down. */
  signal?: AbortSignal;
}

export interface SandboxResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  diff: WorkspaceDiff;
  /** Destinations refused by the egress allowlist. */
  denied: string[];
}

function assertVolumeName(name: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(name)) {
    throw new Error(`"${name}" is not a named volume; host paths cannot be mounted`);
  }
}

function mount(volume: string, path: string, readOnly = false): string[] {
  assertVolumeName(volume);
  return ["-v", `${volume}:${path}${readOnly ? ":ro" : ""}`];
}

export const HARDENING = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges"];

/** Arguments for the agent container. Exported so the isolation guarantees are testable. */
export function createArgs(spec: SandboxSpec, name: string, workVolume: string): string[] {
  const clean = (spec.cleanPaths ?? []).map((path) => `rm -rf -- ${quote(path)}`);
  const setup = [...clean, `cp -R ${INJECT_DIR}/. /`, 'exec "$@"'].join(" && ");
  return [
    "create",
    "--name",
    name,
    "--init",
    ...HARDENING,
    ...(spec.network ? ["--network", spec.network] : []),
    ...(spec.runtime ? ["--runtime", spec.runtime] : []),
    // Docker Desktop resolves the name already; Linux engines need the mapping.
    ...(spec.hostAccess ? ["--add-host", "host.docker.internal:host-gateway"] : []),
    ...mount(workVolume, WORKSPACE_DIR),
    ...(spec.auth ? mount(spec.auth.volume, spec.auth.path) : []),
    ...Object.entries(spec.env ?? {}).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
    "-w",
    WORKSPACE_DIR,
    spec.image,
    "sh",
    "-c",
    setup,
    "sh",
    ...spec.command,
  ];
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Lays out injected files and copies under their absolute in-container paths. */
function stage(spec: SandboxSpec): string {
  const root = mkdtempSync(join(tmpdir(), "tracecage-inject-"));
  const target = (path: string) => {
    if (!posix.isAbsolute(path) || path.split("/").includes("..")) {
      throw new Error(`container path must be absolute and normalized: ${path}`);
    }
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    return full;
  };
  for (const file of spec.files ?? []) writeFileSync(target(file.path), file.content);
  for (const copy of spec.copies ?? []) {
    cpSync(copy.from, target(copy.to), { recursive: true, dereference: true });
  }
  return root;
}

/**
 * Copies {@link OUTPUT_DIR} to the host while the container runs, so no bind mount is needed.
 * Best effort: a failed copy is retried on the next tick and the caller still copies once
 * more after the container stops.
 */
function followOutput(spec: SandboxSpec, container: string, docker: Docker) {
  const { outputDir, onPoll } = spec;
  if (!outputDir || !onPoll) return async () => {};
  mkdirSync(outputDir, { recursive: true });
  let stopped = false;
  let wake = () => {};
  const loop = (async () => {
    while (!stopped) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, spec.pollIntervalMs ?? 1000);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      if (stopped) break;
      try {
        const copy = await docker(["cp", `${container}:${OUTPUT_DIR}/.`, outputDir]);
        if (copy.exitCode === 0) onPoll();
      } catch {
        // The final copy reports persistent failures.
      }
    }
  })();
  /** Waits for a copy in progress, so it cannot race the final one. */
  return async () => {
    stopped = true;
    wake();
    await loop;
  };
}

export async function runSandbox(
  spec: SandboxSpec,
  docker: Docker = dockerCli,
): Promise<SandboxResult> {
  if (!statSync(spec.workspace, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`workspace is not a directory: ${spec.workspace}`);
  }
  const base = `tracecage-base-${spec.runId}`;
  const work = `tracecage-work-${spec.runId}`;
  const seed = `tracecage-seed-${spec.runId}`;
  const agent = `tracecage-run-${spec.runId}`;
  const differ = `tracecage-diff-${spec.runId}`;
  let staged: string | undefined;
  let egress: Egress | undefined;

  try {
    spec.signal?.throwIfAborted();
    await dockerOk(docker, ["volume", "create", base]);
    await dockerOk(docker, ["volume", "create", work]);

    // Copy, never bind-mount: the host workspace cannot be written from any container.
    await dockerOk(docker, [
      "create",
      "--name",
      seed,
      "--user",
      "root",
      "--network",
      "none",
      ...HARDENING,
      "--cap-add",
      "CHOWN",
      "--cap-add",
      "FOWNER",
      "--cap-add",
      "DAC_OVERRIDE",
      ...mount(base, "/tc/base"),
      ...mount(work, "/tc/work"),
      spec.image,
      "chown",
      "-R",
      "node:node",
      "/tc/work",
    ]);
    const source = `${spec.workspace}/.`;
    await dockerOk(docker, ["cp", source, `${seed}:/tc/base`]);
    await dockerOk(docker, ["cp", source, `${seed}:/tc/work`]);
    await dockerOk(docker, ["start", "-a", seed]);

    staged = stage(spec);
    let restricted = spec;
    if (spec.allowedHosts) {
      egress = await startEgress(
        { runId: spec.runId, image: spec.image, allow: spec.allowedHosts },
        docker,
      );
      restricted = { ...spec, network: egress.network, env: { ...spec.env, ...PROXY_ENV } };
    }
    await dockerOk(docker, createArgs(restricted, agent, work));
    await dockerOk(docker, ["cp", `${staged}/.`, `${agent}:${INJECT_DIR}`]);

    let timedOut = false;
    const stop = () => docker(["stop", "-t", "5", agent]);
    const timer = setTimeout(() => {
      timedOut = true;
      void stop();
    }, spec.timeoutSeconds * 1000);
    spec.signal?.addEventListener("abort", stop, { once: true });
    let run: Awaited<ReturnType<Docker>>;
    let unfollow = async () => {};
    try {
      spec.signal?.throwIfAborted();
      unfollow = followOutput(spec, agent, docker);
      run = await docker(["start", "-a", agent], { onOutput: spec.onOutput });
    } finally {
      await unfollow();
      clearTimeout(timer);
      spec.signal?.removeEventListener("abort", stop);
    }

    if (spec.outputDir) {
      mkdirSync(spec.outputDir, { recursive: true });
      await dockerOk(docker, ["cp", `${agent}:${OUTPUT_DIR}/.`, spec.outputDir]);
    }

    const diff = await dockerOk(docker, [
      "run",
      "--name",
      differ,
      "--user",
      "root",
      "--network",
      "none",
      ...HARDENING,
      "--cap-add",
      "DAC_OVERRIDE",
      ...mount(base, "/tc/base", true),
      ...mount(work, "/tc/work", true),
      spec.image,
      "sh",
      "-c",
      DIFF_SCRIPT,
    ]);

    return {
      exitCode: run.exitCode,
      stdout: run.stdout,
      stderr: run.stderr,
      timedOut,
      diff: parseDiffOutput(diff.stdout),
      denied: (await egress?.denied()) ?? [],
    };
  } finally {
    await docker(["rm", "-f", seed, agent, differ]);
    await egress?.close();
    await docker(["volume", "rm", "-f", base, work]);
    if (staged) rmSync(staged, { recursive: true, force: true });
  }
}

/** Runs an agent's interactive login with only its auth volume mounted. */
export async function runAuth(
  options: { image: string; auth: VolumeMount; command: string[]; env?: Record<string, string> },
  docker: Docker = dockerCli,
): Promise<number> {
  const result = await docker(
    [
      "run",
      "--rm",
      "-it",
      "--init",
      ...HARDENING,
      ...mount(options.auth.volume, options.auth.path),
      ...Object.entries(options.env ?? {}).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
      options.image,
      ...options.command,
    ],
    { inherit: true },
  );
  return result.exitCode;
}
