import { posix } from "node:path";
import {
  AGENT_IDS,
  type QaProfile,
  type QaSubject,
  type Snapshot,
  adapterFor,
  readFrontmatter,
  traceCageConfigSchema,
} from "@tracecage/core";
import { z } from "zod";
import { QaError } from "./errors.js";

const target = z.object({
  agent: z.enum(AGENT_IDS),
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
  const { qa } = adapterFor(subject.agent);
  if (!qa) throw new QaError("unsupported_subject");
  if (subject.kind === "plugin" && (!subject.skill || !qa.plugins))
    throw new QaError("unsupported_plugin");
  if (subject.fixture && !qa.fixtures) throw new QaError("unsupported_fixture");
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
  const skillFile = plugin ? `skills/${target.skill}/SKILL.md` : "SKILL.md";
  if (!files.some((f) => f.path === skillFile)) throw new QaError("missing_artifact");
  const source = read(skillFile);
  const header = readFrontmatter(source);
  if (
    !header ||
    typeof header.description !== "string" ||
    !header.description.trim() ||
    header.name !== (plugin ? target.skill : name) ||
    JSON.stringify(header).includes(marker) ||
    !source.includes(marker)
  )
    throw new QaError("invalid_skill_or_marker");
  if (files.some((f) => !f.path || /(^|\/)\.?mcp\.json$/.test(f.path)))
    throw new QaError("recursive_target");
  if (files.some((f) => /(^|\/)hooks\.json$/.test(f.path))) throw new QaError("unsupported_hooks");
  // Claude reads hooks from the frontmatter of skills, commands and agents alike.
  for (const file of files) {
    if (!/(^|\/)SKILL\.md$|^(commands|agents)\/.*\.md$/.test(file.path)) continue;
    const text = read(file.path);
    const meta = readFrontmatter(text);
    if (!meta && text.replace(/^\uFEFF/, "").startsWith("---"))
      throw new QaError("invalid_skill_or_marker");
    if (meta && Object.hasOwn(meta, "hooks")) throw new QaError("unsupported_hooks");
  }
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
  if (!adapter.qa) throw new QaError("unsupported_subject");
  return {
    agent,
    api: adapter.qa.api,
    skill,
    marker,
    fixture: target.fixture,
    command: adapter.runCommand(config.prompt, ctx),
    config: adapter.configFiles(ctx),
  };
}
