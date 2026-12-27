import { isDeepStrictEqual } from "node:util";
import { type WorkspaceDiff, splitUnifiedDiff } from "../../sandbox/diff.js";
import type { QaCallResult } from "../types.js";
import type { QaScenarioCheck, QaStepCheck } from "./schema.js";

export type QaVerdict = "pass" | "fail" | "inconclusive" | "execution_error";

/** Evidence the caller observed outside the target's responses. */
export interface QaEvidence {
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

  if (check.type === "equals") {
    const value = outputValue(result);
    const actual = check.path === undefined ? value : select(value, check.path);
    if (actual === undefined) return missing(expected, "the response has no such output");
    return judged(isDeepStrictEqual(actual, check.value), expected, actual);
  }

  const needle = check.type === "error" ? (check.contains as string) : check.value;
  let actual = textOf(result);
  if (check.type === "contains" && check.path !== undefined) {
    const selected = select(outputValue(result), check.path);
    actual = typeof selected === "string" ? selected : JSON.stringify(selected);
  }
  if (actual === undefined) return missing(expected, "the response has no such output");
  return judged(actual.includes(needle), expected, actual);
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
