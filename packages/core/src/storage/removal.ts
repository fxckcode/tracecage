import { type Stats, lstatSync, rmSync, unlinkSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { type TraceStore, resolveTraceCageHome } from "./index.js";

export type TraceRemovalErrorCode = "not_found" | "active" | "unsafe_id" | "unsafe_workspace";

export class TraceRemovalError extends Error {
  constructor(
    readonly code: TraceRemovalErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TraceRemovalError";
  }
}

export interface TraceRemovalFailure {
  target: "artifacts" | "database";
  message: string;
}

export interface TraceRemovalResult {
  runId: string;
  artifactDir: string;
  artifactsCleared: boolean;
  databaseCleared: boolean;
  failures: TraceRemovalFailure[];
}

export interface RemoveTraceOptions {
  store: TraceStore;
  home?: string;
  runId: string;
  /** Test seam matching the Docker injection pattern; production uses the filesystem remover. */
  removeDirectory?: (path: string) => void;
}

function unsafeId(runId: string): TraceRemovalError {
  return new TraceRemovalError(
    "unsafe_id",
    `Refusing removal for unsafe run id "${runId}": ids must name one direct child of the runs directory`,
  );
}

/**
 * Resolves the only artifact path removal may touch. Run ids are database data, so path
 * separators, dot segments, NULs and any resolved path outside `<home>/runs` are refused.
 */
export function traceRunArtifactDir(home: string, runId: string): string {
  if (
    !runId ||
    runId === "." ||
    runId === ".." ||
    runId.includes("/") ||
    runId.includes("\\") ||
    runId.includes("\0")
  ) {
    throw unsafeId(runId);
  }
  const runsRoot = resolve(home, "runs");
  const artifactDir = resolve(runsRoot, runId);
  const inside = relative(runsRoot, artifactDir);
  if (
    !inside ||
    inside === ".." ||
    inside.startsWith(`..${sep}`) ||
    isAbsolute(inside) ||
    artifactDir === runsRoot
  ) {
    throw unsafeId(runId);
  }
  return artifactDir;
}

/** True when `candidate` is `root` itself or lives below it. */
function sameOrInside(root: string, candidate: string): boolean {
  const inside = relative(resolve(root), resolve(candidate));
  return (
    inside === "" || (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))
  );
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Removes a run artifact directory without dereferencing a symlink at its root. */
function removeArtifactDirectory(path: string): void {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink()) unlinkSync(path);
  else rmSync(path, { recursive: true, force: true });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Removes one terminal run's artifact directory first, then its SQLite row. Keeping the
 * row when artifacts fail makes the operation safe to retry; a database failure after the
 * files are gone is likewise retryable because missing artifacts are already in the desired
 * end state. Other runs, batch members, auth volumes and source workspaces are never inputs
 * to the deletion path.
 */
export function removeTrace(options: RemoveTraceOptions): TraceRemovalResult {
  const home = options.home ?? resolveTraceCageHome();
  const artifactDir = traceRunArtifactDir(home, options.runId);
  const run = options.store.getRun(options.runId);
  if (!run) {
    throw new TraceRemovalError("not_found", `Trace not found: ${options.runId}`);
  }
  if (run.status === "running") {
    throw new TraceRemovalError(
      "active",
      `Refusing to remove active run ${options.runId}; wait for it to finish or stop it first`,
    );
  }
  if (sameOrInside(artifactDir, run.workspaceSrc)) {
    throw new TraceRemovalError(
      "unsafe_workspace",
      `Refusing to remove ${options.runId}: its source workspace is inside the artifact directory`,
    );
  }

  const result: TraceRemovalResult = {
    runId: options.runId,
    artifactDir,
    artifactsCleared: false,
    databaseCleared: false,
    failures: [],
  };

  try {
    (options.removeDirectory ?? removeArtifactDirectory)(artifactDir);
    if (pathExists(artifactDir)) {
      throw new Error(`artifact directory still exists after removal: ${artifactDir}`);
    }
    result.artifactsCleared = true;
  } catch (error) {
    result.failures.push({ target: "artifacts", message: errorMessage(error) });
    return result;
  }

  try {
    options.store.deleteRun(options.runId);
    result.databaseCleared = true;
  } catch (error) {
    result.failures.push({ target: "database", message: errorMessage(error) });
  }
  return result;
}
