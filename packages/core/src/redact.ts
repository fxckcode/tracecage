export interface RedactionOptions {
  /** Extra key names (case-insensitive regex source) whose values are masked. */
  keys?: string[];
  /** Extra regex sources masked inside any string. */
  patterns?: string[];
  /** Literal values to mask, e.g. configured server credentials. */
  secrets?: string[];
  maxBytes?: number;
  /** Debug escape hatch: keep payloads verbatim. */
  disabled?: boolean;
}

export const REDACTED = "[REDACTED]";
export const MIN_SECRET_LENGTH = 6;
const DEFAULT_MAX_BYTES = 16 * 1024;

const SENSITIVE_KEY =
  /authorization|api[-_]?key|secret|passw(or)?d|cookie|credential|private[-_]?key|(access|refresh|auth|session)[-_]?token|(^|[-_])token$/i;

export const SENSITIVE_VALUES = [
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

/** Masks credentials and truncates oversized payloads before anything is persisted. */
export function redact(value: unknown, options: RedactionOptions = {}): unknown {
  if (value === undefined || options.disabled) return value;
  const keys = (options.keys ?? []).map((source) => new RegExp(source, "i"));
  const patterns = [
    ...SENSITIVE_VALUES,
    ...(options.patterns ?? []).map((source) => new RegExp(source, "g")),
  ];
  const secrets = (options.secrets ?? []).filter((secret) => secret.length >= MIN_SECRET_LENGTH);

  const text = (input: string) => {
    let output = input;
    for (const secret of secrets) output = output.replaceAll(secret, REDACTED);
    for (const pattern of patterns) output = output.replace(pattern, REDACTED);
    return output;
  };
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return text(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node === null || typeof node !== "object") return node;
    return Object.fromEntries(
      Object.entries(node).map(([key, child]) => [
        key,
        SENSITIVE_KEY.test(key) || keys.some((k) => k.test(key)) ? REDACTED : walk(child),
      ]),
    );
  };

  const clean = walk(value);
  const serialized = JSON.stringify(clean) ?? "";
  const max = options.maxBytes ?? DEFAULT_MAX_BYTES;
  return serialized.length > max ? { truncated: true, preview: serialized.slice(0, max) } : clean;
}
