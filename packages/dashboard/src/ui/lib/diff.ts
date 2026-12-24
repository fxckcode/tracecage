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
      else if (line.startsWith("+++ ")) current.path = line.slice(4).trim();
    }
  }
  flush();
  return sections;
}
