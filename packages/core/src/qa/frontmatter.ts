import { parse } from "yaml";

/**
 * The YAML mapping that opens a skill or command file. `undefined` when the file has no
 * frontmatter block, or the block is not a mapping that parses.
 */
export function readFrontmatter(source: string): Record<string, unknown> | undefined {
  const block = source.replace(/^\uFEFF/, "").match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (block === undefined) return undefined;
  try {
    const value: unknown = parse(block, { logLevel: "error" });
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
