import { posix } from "node:path";
import {
  type QaProfile,
  type QaSubject,
  type Snapshot,
  adapterFor,
  traceCageConfigSchema,
} from "@tracecage/core";
import { z } from "zod";
import { QaError } from "./errors.js";

const target = z.object({
  agent: z.enum(["claude", "codex"]),
  kind: z.enum(["skill", "plugin"]),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  path: z
    .string()
    .regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
    .refine((p) => p.split("/").every((s) => s !== "." && s !== "..")),
  skill: z
    .string()
    .regex(/^[a-z0-9-]{1,64}$/)
    .optional(),
  fixture: z
    .string()
    .regex(/^[A-Za-z0-9_-]+\.txt$/)
    .optional(),
  marker: z.string().regex(/^[A-Za-z0-9_-]{10,120}$/),
});
export type Subject = z.infer<typeof target>;
export function subjectScope(env: NodeJS.ProcessEnv) {
  const parsed = target.safeParse({
    agent: env.TRACECAGE_QA_AGENT,
    kind: env.TRACECAGE_QA_KIND,
    name: env.TRACECAGE_QA_PROFILE,
    path: env.TRACECAGE_QA_ARTIFACT,
    skill: env.TRACECAGE_QA_SKILL,
    fixture: env.TRACECAGE_QA_FIXTURE,
    marker: env.TRACECAGE_QA_MARKER,
  });
  if (!parsed.success) throw new QaError("unsupported_subject");
  const subject = parsed.data;
  if (subject.kind === "plugin" && (!subject.skill || subject.agent !== "claude"))
    throw new QaError("unsupported_plugin");
  if (subject.fixture && subject.agent !== "claude") throw new QaError("unsupported_fixture");
  const profile: QaProfile = {
    target: { command: "offline-subject", args: [], env: {} },
    include: subject.fixture ? [subject.path, subject.fixture] : [subject.path],
    image: adapterFor(subject.agent).image,
    redaction: { keys: [], patterns: [] },
    limits: { max_calls: 1, lifetime_seconds: 180, call_timeout_seconds: 65 },
  };
  return { subject, profile, tools: ["observe"] };
}

export function stageSubject(target: Subject, snapshot: Snapshot, control: boolean): QaSubject {
  const { agent, name, kind, path, marker } = target;
  const adapter = adapterFor(agent);
  const plugin = kind === "plugin";
  const skill = plugin ? `${name}:${target.skill}` : name;
  const fixtures = snapshot.files.filter((file) => file.path === target.fixture);
  if (target.fixture && !fixtures.length) throw new QaError("missing_fixture");
  const files = snapshot.files
    .filter((file) => file.path.startsWith(`${path}/`))
    .map((file) => ({ ...file, path: file.path.slice(path.length + 1) }));
  const read = (path: string) =>
    Buffer.from(files.find((f) => f.path === path)?.data ?? "", "base64").toString();
  const source = read(plugin ? `skills/${target.skill}/SKILL.md` : "SKILL.md");
  const header = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (
    !header ||
    !/^description:\s*\S/m.test(header[1] ?? "") ||
    header[0].includes(marker) ||
    !source.includes(marker) ||
    (!plugin && !header[0].split(/\r?\n/).includes(`name: ${name}`))
  )
    throw new QaError("invalid_skill_or_marker");
  if (files.some((f) => !f.path || /(^|\/)(\.?mcp\.json|hooks\.json)$/.test(f.path)))
    throw new QaError("recursive_target");
  if (plugin) {
    let manifest: unknown;
    try {
      manifest = JSON.parse(read(".claude-plugin/plugin.json"));
    } catch {
      throw new QaError("invalid_plugin");
    }
    if (
      !z
        .object({
          name: z.literal(name),
          version: z.string().optional(),
          description: z.string().optional(),
        })
        .strict()
        .safeParse(manifest).success
    )
      throw new QaError("invalid_plugin");
  }
  const mount = plugin ? adapter.pluginsMountPath : adapter.skillsMountPath;
  if (!mount) throw new QaError("unsupported_subject");
  const dest = plugin ? mount : posix.join(mount, name);
  snapshot.files = control ? [] : files.map((f) => ({ ...f, path: posix.join(dest, f.path) }));
  snapshot.files.push(...fixtures);
  const config = traceCageConfigSchema.parse({
    version: 1,
    name,
    agents: [agent],
    prompt: "__QA_PROMPT__",
    plugins: plugin && !control ? [{ name, path }] : [],
    network: { mode: "none" },
  });
  const ctx = { config, workspaceDir: "/workspace", gatewayEndpoints: [] };
  return {
    agent,
    skill,
    marker,
    fixture: target.fixture,
    command: adapter.runCommand(config.prompt, ctx),
    config: adapter.configFiles(ctx),
  };
}
