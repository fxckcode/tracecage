import {
  type Run,
  type StoredWorkspaceDiff,
  openTraceStore,
  resolveTraceCageHome,
  sanitizeBinaryPatchSection,
  splitUnifiedDiff,
} from "@tracecage/core";

/** Formats the same stored patch sections shown by the dashboard diff inspector. */
export function formatRunDiff(run: Run, diff: StoredWorkspaceDiff): string {
  const lines = [
    `run ${run.id} (${run.agent}, ${run.scenarioName})`,
    `+${diff.filesAdded} added ~${diff.filesModified} modified -${diff.filesDeleted} deleted`,
  ];
  if (diff.files.length === 0) {
    lines.push("No files changed.");
    return lines.join("\n");
  }

  const sections = splitUnifiedDiff(diff.patch ?? "");
  for (const section of sections) {
    lines.push("", section.path, sanitizeBinaryPatchSection(section.body));
  }

  const patched = new Set(sections.map((section) => section.path));
  for (const file of diff.files.filter((file) => !patched.has(file.path))) {
    lines.push("", `${file.path} (${file.status}, no text patch stored)`);
  }
  return lines.join("\n");
}

/** Reads one run's stored workspace diff from TRACECAGE_HOME; never uses Docker. */
export function readRunDiff(runId: string): string {
  const home = resolveTraceCageHome();
  const store = openTraceStore({ home });
  try {
    const run = store.getRun(runId);
    if (!run) {
      throw new Error(
        `run not found: "${runId}" in TRACECAGE_HOME (${home}). Check the run id in the dashboard or with \`tracecage dashboard\`.`,
      );
    }
    const diff = store.getDiff(run.id);
    if (!diff) {
      throw new Error(
        `no workspace diff recorded for run "${runId}"; the diff is unavailable (the run may still be running or may have failed before the diff was captured).`,
      );
    }
    return formatRunDiff(run, diff);
  } finally {
    store.close();
  }
}
