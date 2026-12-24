export interface WorkspaceDiff {
  filesAdded: number;
  filesModified: number;
  filesDeleted: number;
  patch: string;
}

export const DIFF_SEPARATOR = "---tracecage-patch---";

/**
 * Shell script run in a helper container. Uses a throwaway git dir so that the snapshot
 * includes ignored files, skips any nested `.git`, and never writes into either tree.
 */
export const DIFF_SCRIPT = `set -e
export GIT_DIR=/tmp/tracecage.git
g() { git -c safe.directory='*' -c core.autocrlf=false -c core.quotepath=false -c core.fileMode=false -c user.name=tracecage -c user.email=tracecage@localhost "$@"; }
g init -q
g --work-tree=/tc/base add -A -f
g --work-tree=/tc/base commit -q --allow-empty -m base
g --work-tree=/tc/work add -A -f
g diff --cached --no-renames --name-status
echo '${DIFF_SEPARATOR}'
g diff --cached --no-renames --binary`;

export interface DiffFileSection {
  /** Path taken from the `+++ b/...` header (or `diff --git` fallback). */
  path: string;
  /** Raw patch text for this file's section. */
  body: string;
}

/** Split a unified `git diff` patch into per-file sections. */
export function splitUnifiedDiff(patch: string): DiffFileSection[] {
  const sections: DiffFileSection[] = [];
  let current: { path: string; lines: string[] } | null = null;

  const flush = () => {
    if (current) sections.push({ path: current.path, body: current.lines.join("\n") });
    current = null;
  };

  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      current = { path: m?.[2] ?? line.slice(11).trim(), lines: [line] };
    } else if (current) {
      current.lines.push(line);
      if (line.startsWith("+++ b/")) current.path = line.slice(6).trim();
      else if (line.startsWith("+++ ") && line.slice(4).trim() !== "/dev/null")
        current.path = line.slice(4).trim();
    }
  }
  flush();
  return sections;
}

/** Whether a per-file patch section carries binary patch data rather than text hunks. */
export function isBinaryDiffSection(body: string): boolean {
  return /(^|\n)GIT binary patch(\n|$)/.test(body) || /^Binary files /m.test(body);
}

/**
 * Removes binary patch payloads while keeping the file header and mode/index lines.
 * Text patches are returned unchanged.
 */
export function sanitizeBinaryPatchSection(body: string): string {
  if (!isBinaryDiffSection(body)) return body;
  const lines: string[] = [];
  for (const line of body.split("\n")) {
    if (line === "GIT binary patch") {
      lines.push("[binary patch omitted]");
      break;
    }
    lines.push(line);
    if (line.startsWith("Binary files ")) break;
  }
  return lines.join("\n");
}

export function parseDiffOutput(output: string): WorkspaceDiff {
  const marker = `${DIFF_SEPARATOR}\n`;
  const at = output.indexOf(marker);
  if (at < 0) throw new Error("workspace diff output is missing its separator");
  const statuses = output
    .slice(0, at)
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => line[0]);
  return {
    filesAdded: statuses.filter((s) => s === "A").length,
    filesModified: statuses.filter((s) => s === "M" || s === "T").length,
    filesDeleted: statuses.filter((s) => s === "D").length,
    patch: output.slice(at + marker.length),
  };
}
