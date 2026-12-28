import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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

/** Test profiles for `tracecage qa`, kept at the root of the project under test. */
export const QA_CONFIG_FILE = "tracecage.qa.yaml";

const bounded = (fallback: number, max: number) =>
  z.number().int().positive().max(max).default(fallback);

const qaProfileSchema = z
  .object({
    /**
     * A local server, started inside the sandbox with the snapshot as its cwd. It speaks
     * stdio, or HTTP when `url` names where it listens.
     */
    target: z
      .object({
        command: z.string().min(1),
        args: z.array(z.string()).default([]),
        env: z.record(z.string(), z.string()).default({}),
        url: z
          .string()
          .url()
          .refine((value) => {
            // Runs even after `.url()` failed, and must not throw then.
            if (!URL.canParse(value)) return false;
            const { protocol, hostname } = new URL(value);
            return protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
          }, "must be an http loopback URL: the sandbox has no network")
          .optional(),
        transport: z.enum(["streamable_http", "sse"]).optional(),
        headers: z.record(z.string(), z.string()).optional(),
      })
      .strict(),
    /** Who a scenario step can act as: environment (stdio) or headers (HTTP) on top. */
    identities: z
      .record(
        z.string().regex(/^[\w-]{1,32}$/),
        z
          .object({
            env: z.record(z.string(), z.string()).optional(),
            headers: z.record(z.string(), z.string()).optional(),
          })
          .strict(),
      )
      .refine((all) => Object.keys(all).length <= 5, "at most 5 identities")
      .optional(),
    /** Files and directories, relative to the project root, copied into the sandbox. */
    include: z.array(z.string().min(1)).min(1),
    /** Optional build step (argv), run inside the sandbox before the target, without network. */
    prepare: z.array(z.string()).min(1).optional(),
    /** Local image with node and the target's pre-provisioned dependencies. Never pulled. */
    image: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*$/, "must be an image reference")
      .default("tracecage/base"),
    limits: z
      .object({
        lifetime_seconds: bounded(300, 3600),
        call_timeout_seconds: bounded(30, 600),
        max_calls: bounded(100, 1000),
      })
      .strict()
      .prefault({}),
    redaction: redactionSchema.prefault({}),
  })
  .strict()
  .superRefine((profile, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    const { url, headers, transport } = profile.target;
    if (!url && (headers || transport)) issue("target.headers and transport need target.url");
    for (const [name, identity] of Object.entries(profile.identities ?? {})) {
      if (url && identity.env) issue(`identity "${name}": an HTTP server takes headers, not env`);
      if (!url && identity.headers) issue(`identity "${name}": headers need target.url`);
    }
  });
export type QaProfile = z.infer<typeof qaProfileSchema>;

const qaConfigSchema = z
  .object({ version: z.literal(1), profiles: z.record(z.string(), qaProfileSchema) })
  .strict();

/** Read and validate `<root>/tracecage.qa.yaml`. A link is refused, it could leave the root. */
export function loadQaConfig(root: string): z.infer<typeof qaConfigSchema> {
  const path = join(resolve(root), QA_CONFIG_FILE);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new ConfigError(`Cannot read config file: ${path}`);
  }
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError(`Invalid YAML in ${path}: ${(error as Error).message}`);
  }
  const result = qaConfigSchema.safeParse(raw);
  if (result.success) return result.data;
  const issues = result.error.issues.map(
    (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
  );
  throw new ConfigError(`Invalid config in ${path}:\n  ${issues.join("\n  ")}`, issues);
}

/** The bounded step list `tracecage qa --input` accepts. */
export const qaInputSchema = z
  .object({
    steps: z
      .array(
        z
          .object({
            tool: z.string().min(1),
            args: z.record(z.string(), z.unknown()).default({}),
            /** An identity of the profile. */
            as: z.string().optional(),
            timeout_ms: z.number().int().positive().optional(),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();
export type QaInput = z.infer<typeof qaInputSchema>;
