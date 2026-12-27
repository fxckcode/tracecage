import { isDeepStrictEqual } from "node:util";
import { type WorkspaceDiff, splitUnifiedDiff } from "../../sandbox/diff.js";
import type { QaCallResult } from "../types.js";
import type { QaScenarioCheck, QaStepCheck } from "./schema.js";

export type QaVerdict = "pass" | "fail" | "inconclusive" | "execution_error";

/** Evidence the caller observed outside the target's responses. */
export interface QaEvidence {
  workspacePaths?: { added: string[]; modified: string[]; deleted: string[] };
  workspaceDiff?: WorkspaceDiff;
  toolCalls?: { name: string }[];
}

export interface Judgement {
  verdict: QaVerdict;
  expected: unknown;
  actual: unknown;
  reason?: string;
}

const MAX_OUTPUT_CHARS = 256 * 1024;
const MAX_DEPTH = 64;

/** Iterative, so that hostile nesting cannot overflow the stack here or after this check. */
export function tooDeep(value: unknown): boolean {
  const pending: [unknown, number][] = [[value, 0]];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [node, depth] = next;
    if (node === null || typeof node !== "object") continue;
    if (depth >= MAX_DEPTH) return true;
    for (const child of Object.values(node)) pending.push([child, depth + 1]);
  }
  return false;
}

const judged = (ok: boolean, expected: unknown, actual: unknown): Judgement => ({
  verdict: ok ? "pass" : "fail",
  expected,
  actual,
});

const missing = (expected: unknown, reason: string): Judgement => ({
  verdict: "inconclusive",
  expected,
  actual: null,
  reason,
});

/** The text blocks of a response, or its structured content when it has none. */
function textOf(result: QaCallResult): string | undefined {
  const { content, structuredContent } = result;
  if (typeof content === "string" && content !== "") return content;
  if (Array.isArray(content)) {
    const blocks = content.filter((b) => b?.type === "text" && typeof b.text === "string");
    if (blocks.length > 0) return blocks.map((b) => b.text).join("\n");
  }
  return structuredContent === undefined ? undefined : JSON.stringify(structuredContent);
}

/** The structured content, or the response text parsed as JSON when it is JSON. */
function outputValue(result: QaCallResult): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = textOf(result);
  if (text === undefined) {
    const { content } = result;
    return Array.isArray(content) && content.length === 0 ? undefined : content;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function select(value: unknown, path: string): unknown {
  let node = value;
  for (const key of path.split(".")) {
    if (node === null || typeof node !== "object" || !Object.hasOwn(node, key)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

function tooLarge(result: QaCallResult): boolean {
  try {
    const json = JSON.stringify([result.content, result.structuredContent]);
    return json.length > MAX_OUTPUT_CHARS;
  } catch {
    return true;
  }
}

/** Judge one response. `expectsError` tells whether the step declares an `error` check. */
export function judgeResponse(
  check: QaStepCheck,
  result: QaCallResult,
  expectsError: boolean,
): Judgement {
  const expected =
    check.type === "success"
      ? "success"
      : check.type === "error"
        ? { error: true, contains: check.contains }
        : check.value;

  if (check.type === "success") {
    return judged(!result.isError, expected, result.isError ? "error" : "success");
  }
  if (check.type === "error") {
    if (!result.isError) return judged(false, expected, "success");
    if (check.contains === undefined) return judged(true, expected, "error");
  } else if (result.isError && !expectsError) {
    return { ...judged(false, expected, "error"), reason: "the tool reported an error" };
  }
  if (tooLarge(result)) return missing(expected, "output exceeds the size limit");

  // A check on the raw text never walks the parsed output.
  const walksValue = check.type === "equals" || (check.type === "contains" && check.path);
  const value = walksValue ? outputValue(result) : undefined;
  if (tooDeep(value)) return missing(expected, "output is nested too deeply");

  if (check.type === "equals") {
    const actual = check.path === undefined ? value : select(value, check.path);
    if (actual === undefined) return missing(expected, "the response has no such output");
    return judged(isDeepStrictEqual(actual, check.value), expected, actual);
  }

  const needle = check.type === "error" ? (check.contains as string) : check.value;
  // `actual` stays structured so that redaction can still see its keys.
  const actual =
    check.type === "contains" && check.path !== undefined
      ? select(value, check.path)
      : textOf(result);
  if (actual === undefined) return missing(expected, "the response has no such output");
  const text = typeof actual === "string" ? actual : JSON.stringify(actual);
  return judged(text.includes(needle), expected, actual);
}

/**
 * Changed paths by kind. Read from the `diff --git` and mode header lines only, because
 * patch content is untrusted and could imitate a `+++ b/...` line.
 */
function changedPaths(diff: WorkspaceDiff) {
  const changes = { added: [] as string[], modified: [] as string[], deleted: [] as string[] };
  for (const { body } of splitUnifiedDiff(diff.patch)) {
    const lines = body.split("\n");
    const names = (lines[0] as string).slice("diff --git ".length);
    // Renames are disabled, so the header is `a/P b/P` even when P contains spaces.
    const name = names.slice(2, 2 + (names.length - 5) / 2);
    const file = names === `a/${name} b/${name}` ? name : names;
    if (lines.some((line) => line.startsWith("new file mode "))) changes.added.push(file);
    else if (lines.some((line) => line.startsWith("deleted file mode ")))
      changes.deleted.push(file);
    else changes.modified.push(file);
  }
  return changes;
}

export function judgeEvidence(check: QaScenarioCheck, evidence: QaEvidence): Judgement {
  if (check.type === "tool_calls") {
    const min = check.min ?? (check.max === 0 ? 0 : 1);
    const expected = { tool: check.tool, min, max: check.max };
    if (!evidence.toolCalls) return missing(expected, "no tool calls were observed");
    const calls = evidence.toolCalls.filter((call) => call.name === check.tool).length;
    return judged(calls >= min && calls <= (check.max ?? calls), expected, calls);
  }
  const expected = {
    added: [...check.added].sort(),
    modified: [...check.modified].sort(),
    deleted: [...check.deleted].sort(),
  };
  if (evidence.workspacePaths) {
    const actual = evidence.workspacePaths;
    for (const paths of Object.values(actual)) paths.sort();
    return judged(isDeepStrictEqual(actual, expected), expected, actual);
  }
  const diff = evidence.workspaceDiff;
  if (!diff) return missing(expected, "no workspace diff was supplied");
  const actual = changedPaths(diff);
  if (
    actual.added.length !== diff.filesAdded ||
    actual.modified.length !== diff.filesModified ||
    actual.deleted.length !== diff.filesDeleted
  ) {
    return missing(expected, "the workspace patch does not match its file counts");
  }
  for (const paths of Object.values(actual)) paths.sort();
  return judged(isDeepStrictEqual(actual, expected), expected, actual);
}
