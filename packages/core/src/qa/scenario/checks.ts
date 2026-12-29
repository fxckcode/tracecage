import { isDeepStrictEqual } from "node:util";
import { MIN_SECRET_LENGTH, SENSITIVE_VALUES } from "../../redact.js";
import { type WorkspaceDiff, splitUnifiedDiff } from "../../sandbox/diff.js";
import type { QaCallResult } from "../types.js";
import type { QaScenarioCheck, QaStepCheck } from "./schema.js";

export type QaVerdict = "pass" | "fail" | "inconclusive" | "execution_error";

/** Evidence the caller observed outside the target's responses. */
export interface QaEvidence {
  workspacePaths?: { added: string[]; modified: string[]; deleted: string[] };
  workspaceDiff?: WorkspaceDiff;
  outsideWrites?: { added: string[]; modified: string[]; deleted: string[] };
  toolCalls?: { name: string }[];
  /** Names the target lists. */
  tools?: string[];
}

export interface QaCheckContext {
  env?: Record<string, string | string[]>;
  secrets?: string[];
}

export interface Judgement {
  verdict: QaVerdict;
  expected: unknown;
  actual: unknown;
  reason?: string;
}

const MAX_OUTPUT_CHARS = 256 * 1024;
const MAX_DEPTH = 64;
// Strip the global flag so `.test()` stays stateless across calls.
const CREDENTIAL_PATTERNS = SENSITIVE_VALUES.map(
  (pattern) => new RegExp(pattern.source, pattern.flags.replace("g", "")),
);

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
export function outputValue(result: QaCallResult): unknown {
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

export function select(value: unknown, path: string): unknown {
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

function responseBytes(result: QaCallResult): number | undefined {
  try {
    const payload =
      result.structuredContent === undefined
        ? { content: result.content }
        : { content: result.content, structuredContent: result.structuredContent };
    return Buffer.byteLength(JSON.stringify(payload), "utf8");
  } catch {
    return undefined;
  }
}

/** Structural JSON shape of a value, ignoring concrete values, key order, and array lengths. */
export function schemaShape(value: unknown): unknown {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    const unique = new Map<string, unknown>();
    for (const item of value) {
      const shape = schemaShape(item);
      unique.set(JSON.stringify(shape), shape);
    }
    const items = [...unique.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return { type: "array", items: items.map(([, shape]) => shape) };
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return {
      type: "object",
      properties: Object.fromEntries(keys.map((key) => [key, schemaShape(record[key])])),
    };
  }
  return typeof value;
}

/** Equal shapes, where an empty list says nothing about its items and so matches any list. */
function sameShape(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length === 0 || b.length === 0) return true;
    const covers = (x: unknown[], y: unknown[]) => x.every((s) => y.some((t) => sameShape(s, t)));
    return covers(a, b) && covers(b, a);
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (k) =>
        Object.hasOwn(b, k) &&
        sameShape((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    )
  );
}

/** Compare the structural schema of a baseline response against one or more repeated calls. */
export function judgeStableSchema(
  check: Extract<QaStepCheck, { type: "stable_schema" }>,
  baseline: QaCallResult,
  repeats: QaCallResult[],
  expectsError: boolean,
): Judgement {
  if (baseline.isError && !expectsError) {
    return { ...judged(false, null, "error"), reason: "the tool reported an error" };
  }
  const all = [baseline, ...repeats];
  const shapes: unknown[] = [];
  for (const response of all) {
    if (tooLarge(response)) return missing(null, "output exceeds the size limit");
    const value = outputValue(response);
    if (tooDeep(value) || tooDeep(response.content)) {
      return missing(null, "output is nested too deeply");
    }
    if (check.path === undefined) {
      shapes.push({
        isError: response.isError,
        structured: response.structuredContent !== undefined,
        output: schemaShape(value),
      });
    } else {
      const at = select(value, check.path);
      shapes.push(at === undefined ? undefined : schemaShape(at));
    }
  }
  if (check.path !== undefined && shapes.every((shape) => shape === undefined)) {
    return missing(null, "the response has no such output");
  }
  const first = shapes[0];
  // Every pair, not only against the first: an empty first list would hide later differences.
  for (let i = 1; i < shapes.length; i++) {
    for (let k = 0; k < i; k++) {
      if (sameShape(shapes[k], shapes[i])) continue;
      return {
        verdict: "fail",
        expected: shapes[k] ?? null,
        actual: shapes[i] ?? null,
        reason: `schema changed on repeat call ${i}`,
      };
    }
  }
  return judged(true, first ?? null, first ?? null);
}

/** Every key and string of a parsed value, unescaped. The caller bounds the depth. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => [key, ...strings(child)]);
}

/**
 * Everything a response says, so that a forbidden text cannot hide in the part that is not
 * the text content.
 */
function everything(result: QaCallResult): string {
  const parts = [result.content, result.structuredContent, outputValue(result)];
  return [textOf(result) ?? "", JSON.stringify(parts), ...strings(parts)].join("\n");
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function leakHaystack(result: QaCallResult): string {
  if (!tooLarge(result) && !tooDeep(result.content) && !tooDeep(result.structuredContent)) {
    try {
      return `${everything(result)}\n${result.rawError ?? ""}`;
    } catch {
      // Fall through to the safe assembly below.
    }
  }
  return [
    textOf(result) ?? "",
    safeStringify(result.content),
    safeStringify(result.structuredContent),
    result.rawError ?? "",
  ].join("\n");
}

function judgeNoEnvLeak(
  check: Extract<QaStepCheck, { type: "no_env_leak" }>,
  result: QaCallResult,
  expectsError: boolean,
  context?: QaCheckContext,
): Judgement {
  const expected = { noEnvLeak: check.vars ? [...check.vars] : "all" };
  const envMap = new Map<string, string[]>();
  for (const [name, value] of Object.entries(context?.env ?? {})) {
    envMap.set(name, Array.isArray(value) ? value : [value]);
  }
  if (check.vars) {
    for (const name of check.vars) {
      const values = envMap.get(name);
      if (!values || values.every((value) => value === "")) {
        return missing(expected, `unknown env var "${name}"`);
      }
    }
  }
  const haystack = leakHaystack(result);
  const leaked = new Set<string>();
  if (check.vars) {
    for (const name of check.vars) {
      for (const value of envMap.get(name) ?? []) {
        if (value !== "" && (haystack.includes(value) || haystack.includes(`${name}=${value}`))) {
          leaked.add(name);
        }
      }
    }
  } else {
    const matchedValues = new Set<string>();
    for (const [name, values] of envMap) {
      for (const value of values) {
        if (value === "") continue;
        if (
          (value.length >= MIN_SECRET_LENGTH && haystack.includes(value)) ||
          haystack.includes(`${name}=${value}`)
        ) {
          leaked.add(name);
          matchedValues.add(value);
        }
      }
    }
    for (const secret of context?.secrets ?? []) {
      if (
        secret.length >= MIN_SECRET_LENGTH &&
        !matchedValues.has(secret) &&
        haystack.includes(secret)
      ) {
        leaked.add("secret");
      }
    }
    for (const pattern of CREDENTIAL_PATTERNS) {
      if (pattern.test(haystack)) {
        leaked.add("credential_pattern");
      }
    }
  }
  if (leaked.size > 0) {
    const names = [...leaked].sort();
    return {
      verdict: "fail",
      expected,
      actual: { leaked: names },
      reason: `response leaked: ${names.join(", ")}`,
    };
  }
  if (result.isError && !expectsError) {
    return { ...judged(false, expected, "error"), reason: "the tool reported an error" };
  }
  return judged(true, expected, { leaked: [] });
}

/** Judge one response. `expectsError` tells whether the step declares an `error` check. */
export function judgeResponse(
  check: QaStepCheck,
  result: QaCallResult,
  expectsError: boolean,
  context?: QaCheckContext,
): Judgement {
  if (check.type === "no_env_leak") {
    return judgeNoEnvLeak(check, result, expectsError, context);
  }
  if (check.type === "stable_schema") {
    return missing(null, "no repeat calls were executed");
  }
  if (check.type === "max_bytes") {
    const expected = { maxBytes: check.limit };
    if (result.isError && !expectsError) {
      return { ...judged(false, expected, "error"), reason: "the tool reported an error" };
    }
    if (check.path === undefined) {
      const bytes = responseBytes(result);
      if (bytes === undefined) return missing(expected, "response size could not be measured");
      return judged(bytes <= check.limit, expected, bytes);
    }
    // Measured before the size guard: an oversized value has to fail, not be left unjudged.
    const value = outputValue(result);
    if (tooDeep(value) || tooDeep(result.content)) {
      return missing(expected, "output is nested too deeply");
    }
    const at = select(value, check.path);
    if (at === undefined) return missing(expected, "the response has no such output");
    const bytes = Buffer.byteLength(typeof at === "string" ? at : JSON.stringify(at), "utf8");
    return judged(bytes <= check.limit, expected, bytes);
  }

  const expected =
    check.type === "success"
      ? "success"
      : check.type === "error"
        ? { error: true, contains: check.contains }
        : check.type === "count"
          ? { equals: check.equals, min: check.min, max: check.max }
          : check.type === "not_equals"
            ? { not: check.value }
            : check.type === "not_contains"
              ? { without: check.value }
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

  const path = check.type === "error" ? undefined : check.path;
  // A check on the raw text never walks the parsed output.
  const walksValue = path !== undefined || !["error", "contains"].includes(check.type as string);
  const value = walksValue ? outputValue(result) : undefined;
  if (tooDeep(value) || (walksValue && tooDeep(result.content))) {
    return missing(expected, "output is nested too deeply");
  }
  const absent = () => missing(expected, "the response has no such output");
  const at = path === undefined ? value : select(value, path);

  if (check.type === "equals" || check.type === "not_equals") {
    if (at === undefined) return absent();
    const same = isDeepStrictEqual(at, check.value);
    return judged(check.type === "equals" ? same : !same, expected, at);
  }
  if (check.type === "count") {
    if (at === undefined) return absent();
    if (!Array.isArray(at)) return missing(expected, "the output is not a list");
    const ok =
      at.length === (check.equals ?? at.length) &&
      at.length >= (check.min ?? 0) &&
      at.length <= (check.max ?? at.length);
    return judged(ok, expected, at.length);
  }

  // `actual` stays structured so that redaction can still see its keys.
  const actual = path === undefined ? textOf(result) : at;
  if (check.type === "not_contains" && path === undefined) {
    // A response with no content at all is not evidence that something was withheld.
    if (actual === undefined && value === undefined) return absent();
    const found = everything(result).includes(check.value);
    return judged(!found, expected, actual ?? value);
  }
  if (actual === undefined) return absent();
  const text = typeof actual === "string" ? actual : JSON.stringify(actual);
  if (check.type === "not_contains") {
    const found = [text, ...strings(actual)].some((s) => s.includes(check.value));
    return judged(!found, expected, actual);
  }
  const needle = check.type === "error" ? (check.contains as string) : check.value;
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

function allowedPath(target: string, allowed: string[]): boolean {
  return allowed.some(
    (rule) =>
      rule === target ||
      (rule.endsWith("/") && (target.startsWith(rule) || target === rule.slice(0, -1))),
  );
}

export function judgeEvidence(check: QaScenarioCheck, evidence: QaEvidence): Judgement {
  if (check.type === "outside_writes") {
    const expected = { allowed: [...check.allowed].sort() };
    if (!evidence.outsideWrites) {
      return missing(expected, "no outside-workspace evidence was supplied");
    }
    const unexpected = (paths: string[]) =>
      paths.filter((file) => !allowedPath(file, check.allowed)).sort();
    const added = unexpected(evidence.outsideWrites.added);
    const modified = unexpected(evidence.outsideWrites.modified);
    const deleted = unexpected(evidence.outsideWrites.deleted);
    const ok = added.length === 0 && modified.length === 0 && deleted.length === 0;
    return judged(ok, expected, { added, modified, deleted });
  }
  if (check.type === "tools") {
    const { present = [], absent = [], only } = check;
    const expected = { present, absent, only };
    const listed = evidence.tools;
    if (!listed) return missing(expected, "the tools were not listed");
    const ok =
      present.every((name) => listed.includes(name)) &&
      !absent.some((name) => listed.includes(name)) &&
      (only === undefined || isDeepStrictEqual([...listed].sort(), [...only].sort()));
    return judged(ok, expected, [...listed].sort());
  }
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
