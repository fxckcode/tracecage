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
