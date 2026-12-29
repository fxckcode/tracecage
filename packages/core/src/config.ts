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

const EXACT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const UV_EXACT_VERSION = /^[0-9A-Za-z._+-]+$/;
const NPM_RUNNER_VALUE_FLAGS = new Set([
  "-c",
  "--call",
  "--cache",
  "--userconfig",
  "--registry",
  "--prefix",
  "-w",
  "--workspace",
  "--shell",
  "-C",
  "--dir",
  "-F",
  "--filter",
  "--cwd",
  "--loglevel",
]);
const NPM_RUNNER_BOOL_FLAGS = new Set([
  "-n",
  "-y",
  "--yes",
  "--no",
  "-q",
  "--quiet",
  "--silent",
  "--prefer-offline",
  "--no-install",
  "--offline",
]);
const UV_RUNNER_VALUE_FLAGS = new Set([
  "-p",
  "--python",
  "--with",
  "--index-url",
  "--extra-index-url",
  "--cache-dir",
  "--default-index",
  "--index",
  "--directory",
  "--project",
]);

function isPinnedPackageSpec(spec: string, style: "npm" | "uv"): boolean {
  if (
    spec.startsWith("./") ||
    spec.startsWith("../") ||
    spec.startsWith("/") ||
    spec.startsWith("file:")
  ) {
    return true;
  }
  if (style === "uv") {
    const eq = spec.indexOf("==");
    // uv also takes `name@1.2.3` as an exact pin; `name@latest` is not one.
    if (eq <= 0) return /^[^@\s]+@\d+(\.\d+)*[0-9A-Za-z.+-]*$/.test(spec);
    const version = spec.slice(eq + 2).trim();
    return version.length > 0 && !version.includes("*") && UV_EXACT_VERSION.test(version);
  }
  let at: number;
  if (spec.startsWith("@")) {
    const slash = spec.indexOf("/");
    at = slash > 0 ? spec.indexOf("@", slash + 1) : -1;
  } else {
    at = spec.indexOf("@");
  }
  return at > 0 && EXACT_SEMVER.test(spec.slice(at + 1));
}

const binName = (command: string) =>
  command
    .split(/[\\/]/)
    .pop()
    ?.toLowerCase()
    .replace(/\.(cmd|exe|bat)$/i, "") ?? "";

/** The command lines a launcher such as `cmd /c`, `sh -c` or `env` runs, if it is one. */
function launched(bin: string, args: string[]): string[][] | undefined {
  const words = (line: string) =>
    line
      .trim()
      .split(/\s+/)
      .map((word) => word.replace(/^["']|["']$/g, ""))
      .filter(Boolean);
  /** Past assignments and words that only run what follows them. */
  const command = (line: string[]) => {
    const at = line.findIndex((w) => !/^(\w+=.*|exec|command|nohup)$/.test(w));
    return at < 0 ? [] : line.slice(at);
  };
  if (bin === "cmd") {
    const at = args.findIndex((a) => /^\/[ck]$/i.test(a));
    return at < 0 ? [] : [args.slice(at + 1).flatMap(words)];
  }
  if (["sh", "bash", "dash", "zsh"].includes(bin)) {
    const at = args.findIndex((a) => /^-[a-z]*c$/.test(a));
    return at < 0
      ? []
      : (args[at + 1] ?? "").split(/&&|\|\||[;|\n]/).map((line) => command(words(line)));
  }
  if (bin === "env") {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] as string;
      if (/^(-u|-C|--unset|--chdir)$/.test(arg)) i++;
      else if (!arg.startsWith("-") && !arg.includes("=")) return [args.slice(i)];
    }
    return [];
  }
  return undefined;
}

/** Where `exec` or `dlx` sits, past any flags written before it. */
function subcommand(args: string[]): number {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (NPM_RUNNER_VALUE_FLAGS.has(arg)) i++;
    else if (!arg.startsWith("-")) return i;
  }
  return -1;
}

/**
 * Detects package-runner invocations (`npx`, `bunx`, `bun x`, `pnpx`, `npm exec`, `pnpm dlx`,
 * `yarn dlx`, `uvx`, `uv tool run`), also behind `cmd /c`, `sh -c` or `env`, that do not pin an
 * exact version. It reads the command line only: a script file that calls one is not seen.
 */
export function findUnpinnedPackageRunner(command: string, args: string[]): string | undefined {
  const bin = binName(command);
  const inner = launched(bin, args);
  if (inner) {
    for (const [first, ...rest] of inner) {
      const found = first === undefined ? undefined : findUnpinnedPackageRunner(first, rest);
      if (found) return found;
    }
    return undefined;
  }

  const at = subcommand(args);
  const verb = args[at];
  /** The arguments without the subcommand, so that flags written before it still count. */
  const without = () => [...args.slice(0, at), ...args.slice(at + 1)];

  let runner: string;
  let runnerArgs: string[];
  let style: "npm" | "uv";

  if (bin === "npx" || bin === "bunx" || bin === "pnpx") {
    runner = bin;
    runnerArgs = args;
    style = "npm";
  } else if (bin === "bun" && verb === "x") {
    runner = "bun x";
    runnerArgs = without();
    style = "npm";
  } else if (bin === "npm" && (verb === "exec" || verb === "x")) {
    runner = "npm exec";
    runnerArgs = without();
    style = "npm";
  } else if ((bin === "pnpm" || bin === "yarn") && verb === "dlx") {
    runner = `${bin} dlx`;
    runnerArgs = without();
    style = "npm";
  } else if (bin === "uvx") {
    runner = "uvx";
    runnerArgs = args;
    style = "uv";
  } else if (bin === "uv" && args[0] === "tool" && args[1] === "run") {
    runner = "uv tool run";
    runnerArgs = args.slice(2);
    style = "uv";
  } else {
    return undefined;
  }

  let noInstall = false;
  let hasCall = false;
  const packages: string[] = [];
  let positional: string | undefined;

  for (let i = 0; i < runnerArgs.length; i++) {
    const arg = runnerArgs[i] as string;
    if (arg === "--") {
      if (i + 1 < runnerArgs.length) positional = runnerArgs[i + 1];
      break;
    }
    if (arg === "--no-install" || arg === "--no" || arg === "--offline") {
      noInstall = true;
      continue;
    }
    if (style === "npm") {
      if (arg === "-p" || arg === "--package") {
        const next = runnerArgs[i + 1];
        if (next !== undefined) {
          packages.push(next);
          i++;
        }
        continue;
      }
      if (arg.startsWith("--package=")) {
        packages.push(arg.slice("--package=".length));
        continue;
      }
      if (arg === "-c" || arg === "--call") {
        hasCall = true;
        i++;
        continue;
      }
      if (arg.startsWith("--call=")) {
        hasCall = true;
        continue;
      }
      if (NPM_RUNNER_VALUE_FLAGS.has(arg)) {
        i++;
        continue;
      }
      if (NPM_RUNNER_BOOL_FLAGS.has(arg) || arg.startsWith("-")) {
        continue;
      }
    } else {
      if (arg === "--from") {
        const next = runnerArgs[i + 1];
        if (next !== undefined) {
          packages.push(next);
          i++;
        }
        continue;
      }
      if (arg.startsWith("--from=")) {
        packages.push(arg.slice("--from=".length));
        continue;
      }
      if (UV_RUNNER_VALUE_FLAGS.has(arg)) {
        i++;
        continue;
      }
      if (arg.startsWith("-")) {
        continue;
      }
    }
    positional = arg;
    break;
  }

  if (noInstall && packages.length === 0) return undefined;
  if (packages.length === 0 && positional !== undefined && !(style === "npm" && hasCall)) {
    packages.push(positional);
  }
  if (packages.length === 0) return undefined;

  for (const spec of packages) {
    if (!isPinnedPackageSpec(spec, style)) {
      return `unpinned package runner "${runner} ${spec}"`;
    }
  }
  return undefined;
}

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
    const unpinnedTarget = findUnpinnedPackageRunner(profile.target.command, profile.target.args);
    if (unpinnedTarget) {
      issue(
        `${unpinnedTarget} pulls fresh code on every launch and is not allowed in QA profiles; pin an exact version, or add --no-install to run one already in include or the image`,
      );
    }
    if (profile.prepare?.length) {
      const unpinnedPrepare = findUnpinnedPackageRunner(
        profile.prepare[0] as string,
        profile.prepare.slice(1),
      );
      if (unpinnedPrepare) {
        issue(
          `${unpinnedPrepare} pulls fresh code on every launch and is not allowed in QA profiles; pin an exact version, or add --no-install to run one already in include or the image`,
        );
      }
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
