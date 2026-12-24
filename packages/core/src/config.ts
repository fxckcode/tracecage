import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const AGENT_IDS = ["claude", "codex", "opencode", "agy"] as const;
export type AgentId = (typeof AGENT_IDS)[number];

const serverNamePattern = /^[a-z0-9][a-z0-9_-]*$/;

const stdioServerSchema = z.object({
  name: z.string().regex(serverNamePattern, "must match /^[a-z0-9][a-z0-9_-]*$/"),
  transport: z.literal("stdio"),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
});

const httpServerSchema = z.object({
  name: z.string().regex(serverNamePattern, "must match /^[a-z0-9][a-z0-9_-]*$/"),
  transport: z.enum(["streamable_http", "sse"]),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
});

export const mcpServerSchema = z.discriminatedUnion("transport", [
  stdioServerSchema,
  httpServerSchema,
]);
export type McpServerConfig = z.infer<typeof mcpServerSchema>;

const namedPathSchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
});

const regexSource = z.string().refine(
  (source) => {
    try {
      new RegExp(source);
      return true;
    } catch {
      return false;
    }
  },
  { message: "must be a valid regular expression" },
);

const redactionSchema = z
  .object({
    keys: z.array(regexSource).default([]),
    patterns: z.array(regexSource).default([]),
  })
  .strict();

const networkSchema = z
  .object({
    mode: z.enum(["open", "allowlist", "none"]).default("open"),
    allow: z
      .array(z.string().regex(/^(\*\.)?[a-zA-Z0-9.-]+(:\d{1,5})?$/, 'expected "host[:port]"'))
      .default([]),
  })
  .strict();

const otelSchema = z
  .object({ endpoint: z.string().url(), headers: z.record(z.string(), z.string()).optional() })
  .strict();

export const traceCageConfigSchema = z
  .object({
    version: z.literal(1),
    name: z.string().min(1, "scenario name is required"),
    agents: z
      .array(z.enum(AGENT_IDS))
      .min(1, "at least one agent is required")
      .refine((agents) => new Set(agents).size === agents.length, {
        message: "agents must be unique",
      }),
    workspace: z.string().min(1).default("./workspace"),
    prompt: z.string().min(1, "prompt is required"),
    timeout_seconds: z.number().int().positive().default(300),
    mcp_servers: z
      .array(mcpServerSchema)
      .default([])
      .refine((servers) => new Set(servers.map((s) => s.name)).size === servers.length, {
        message: "mcp_servers names must be unique",
      }),
    skills: z.array(namedPathSchema).default([]),
    plugins: z.array(namedPathSchema).default([]),
    redaction: redactionSchema.prefault({}),
    network: networkSchema.prefault({}),
    /** OCI runtime for the agent container, e.g. a microVM runtime (experimental). */
    runtime: z.string().min(1).optional(),
    otel: otelSchema.optional(),
  })
  .strict();
export type TraceCageConfig = z.infer<typeof traceCageConfigSchema>;

export class ConfigError extends Error {
  constructor(
    message: string,
    public readonly issues: string[] = [],
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface ParseConfigOptions {
  /** Path the config was loaded from; used for error messages and resolving `workspace`. */
  sourcePath?: string;
}

/**
 * Parse and validate a `tracecage.yaml` document. Throws {@link ConfigError} with
 * one `path.to.field: message` entry per issue, or the YAML line number on syntax errors.
 */
export function parseConfig(yamlText: string, options: ParseConfigOptions = {}): TraceCageConfig {
  const source = options.sourcePath ?? "<inline>";

  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Invalid YAML in ${source}: ${detail}`);
  }

  const result = traceCageConfigSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map(
      (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
    );
    throw new ConfigError(`Invalid config in ${source}:\n  ${issues.join("\n  ")}`, issues);
  }

  const config = result.data;
  if (options.sourcePath) {
    config.workspace = resolve(dirname(options.sourcePath), config.workspace);
  }
  return config;
}

/** Read, parse, and validate a `tracecage.yaml` file. */
export function loadConfig(path: string): TraceCageConfig {
  const resolved = resolve(path);
  let text: string;
  try {
    text = readFileSync(resolved, "utf8");
  } catch {
    throw new ConfigError(`Cannot read config file: ${resolved}`);
  }
  return parseConfig(text, { sourcePath: resolved });
}
