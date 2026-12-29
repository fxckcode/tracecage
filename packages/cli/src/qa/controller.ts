import { randomUUID } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type QaResult,
  type QaScenario,
  type QaSession,
  type Snapshot,
  evaluateQaScenario,
  loadQaProfile,
  openQaSession,
  qaScenarioSchema,
  redact,
  takeSnapshot,
} from "@tracecage/core";
import { buildQaDriverBundle } from "@tracecage/gateway";
import { z } from "zod";
import { discountContaminated } from "./verdict.js";

import { QaError } from "./errors.js";
import { type Subject, stageSubject, subjectScope } from "./subject.js";
const session = z.strictObject({ sessionId: z.uuid() });
export const operations = {
  qa_plan: z.strictObject({
    scenario: qaScenarioSchema.optional(),
    withoutArtifact: z.boolean().optional(),
  }),
  qa_start: z.strictObject({ planId: z.uuid() }),
  qa_tools: session,
  qa_call: session,
  qa_status: session,
  qa_report: session,
  qa_stop: session,
};

function directProfile(root: string, name: string) {
  const profile = loadQaProfile(root, name);
  if (
    /^tracecage(?:\.exe)?$/i.test(profile.target.command.split(/[\\/]/).pop() ?? "") ||
    (profile.target.args.includes("mcp") &&
      profile.target.args.some((a) => a.includes("tracecage")))
  )
    throw new QaError("recursive_target");
  return profile;
}

export function scope(env: NodeJS.ProcessEnv) {
  const root = env.TRACECAGE_QA_ROOT;
  const name = env.TRACECAGE_QA_PROFILE;
  if (!root || !name) throw new QaError("scope_required");
  if (env.TRACECAGE_QA_AGENT || env.TRACECAGE_QA_ARTIFACT)
    return { root: realpathSync(root), name, home: env.TRACECAGE_HOME, ...subjectScope(env) };
  const profile = directProfile(root, name);
  const tools =
    env.TRACECAGE_QA_TOOLS?.split(",")
      .map((s) => s.trim())
      .filter(Boolean) ?? [];
  return {
    root: realpathSync(root),
    name,
    profile,
    tools,
    subject: undefined as Subject | undefined,
    home: env.TRACECAGE_HOME,
  };
}

type Scope = ReturnType<typeof scope>;

/** Says whether an approved input is absent or is something a snapshot refuses to copy. */
function approvedSnapshot(root: string, include: string[], fixture?: string): Snapshot {
  try {
    return takeSnapshot(root, include);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    if (!reason.endsWith(" does not exist")) throw new QaError("unsafe_artifact");
    throw new QaError(
      fixture && reason.includes(`"${fixture}"`) ? "missing_fixture" : "missing_artifact",
    );
  }
}
interface Plan {
  id: string;
  snapshot: string;
  scenario?: QaScenario;
  control: boolean;
}

class Run {
  readonly id = randomUUID();
  readonly abort = new AbortController();
  readonly expires: number;
  readonly timer: ReturnType<typeof setTimeout>;
  ready?: Promise<QaSession>;
  report?: QaResult;
  state: "starting" | "ready" | "running" | "complete" | "stopped" | "expired" = "starting";
  constructor(
    readonly plan: Plan,
    seconds: number,
  ) {
    this.expires = Date.now() + seconds * 1000;
    this.timer = setTimeout(() => void this.stop("expired"), seconds * 1000);
  }
  async stop(state: "stopped" | "expired" = "stopped") {
    clearTimeout(this.timer);
    this.state = state;
    if (state === "expired" || !this.report) this.abort.abort();
    const session = await this.ready?.catch(() => undefined);
    await session?.close();
    return { stopped: true };
  }
}

// One stdio connection owns one active run. No caller-supplied paths or command strings.
export class Controller {
  private plan?: Plan;
  private run?: Run;
  constructor(private readonly policy: Scope) {}

  /** The profile approved when the server started; an edit needs a restart to take effect. */
  private approvedProfile() {
    const { root, name, profile, subject } = this.policy;
    if (subject) return profile;
    let current: unknown;
    try {
      current = loadQaProfile(root, name);
    } catch {
      throw new QaError("restart_required");
    }
    if (!isDeepStrictEqual(current, profile)) throw new QaError("restart_required");
    return profile;
  }

  private preview(scenario?: QaScenario, control = false) {
    const { root, name, tools } = this.policy;
    const profile = this.approvedProfile();
    const benchmark = scenario?.benchmark;
    if ([scenario?.target, scenario?.fixture].some((v) => v?.includes("://")))
      throw new QaError("external_target");
    if (scenario?.steps.some((step) => !tools.includes(step.tool)))
      throw new QaError("tool_denied");
    const identities = [
      ...(scenario?.steps.map((step) => step.as) ?? []),
      ...(scenario?.checks.map((check) => (check.type === "tools" ? check.as : undefined)) ?? []),
    ];
    if (identities.some((as) => as !== undefined && !Object.hasOwn(profile.identities ?? {}, as)))
      throw new QaError("invalid_request");
    const repeats = (scenario?.steps ?? []).reduce(
      (sum, step) =>
        sum +
        step.expect.reduce(
          (max, check) => (check.type === "stable_schema" ? Math.max(max, check.repeats) : max),
          0,
        ),
      0,
    );
    const calls =
      (scenario?.steps.length ?? 0) +
      repeats +
      (benchmark ? benchmark.samples + benchmark.warmup : 0);
    if (calls > profile.limits.max_calls) throw new QaError("budget_exceeded");
    const subject = this.policy.subject;
    const selection = approvedSnapshot(root, profile.include, subject?.fixture);
    if (control && !subject) throw new QaError("invalid_request");
    if (subject) {
      stageSubject(subject, selection, control);
      if (scenario && (scenario.steps.length !== 1 || benchmark))
        throw new QaError("invalid_subject_scenario");
    }
    const snapshot = selection.id;
    this.plan = { id: randomUUID(), snapshot, scenario, control };
    return {
      planId: this.plan.id,
      profile: name,
      snapshot,
      mode: subject ? "agent" : "direct",
      agent: subject?.agent,
      kind: subject?.kind,
      withoutArtifact: control,
      tools,
      calls,
      // These steps expect an error, so their arguments skip the schema check.
      unvalidatedSteps: (scenario?.steps ?? [])
        .filter((step) => step.expect.some((check) => check.type === "error"))
        .map((step) => step.id),
      limits: profile.limits,
      network: "none",
      writes: "disposable workspace",
      fixture: subject?.fixture ?? "approved snapshot",
    };
  }

  private async start(planId: string, signal?: AbortSignal) {
    const plan = this.plan;
    if (!plan || plan.id !== planId) throw new QaError("invalid_plan");
    if (this.run && !["stopped", "expired"].includes(this.run.state)) throw new QaError("busy");
    this.plan = undefined;
    const { root, name, home } = this.policy;
    const profile = this.approvedProfile();
    const snapshot = approvedSnapshot(root, profile.include, this.policy.subject?.fixture);
    if (snapshot.id !== plan.snapshot) throw new QaError("plan_changed");
    const subject = this.policy.subject
      ? stageSubject(this.policy.subject, snapshot, plan.control)
      : undefined;
    const run = new Run(plan, profile.limits.lifetime_seconds);
    this.run = run;
    const cancel = () => void run.stop();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      run.ready = buildQaDriverBundle().then(async (driverBundle) => {
        try {
          return await openQaSession({
            root,
            profile: name,
            home,
            driverBundle,
            subject,
            scenario: plan.scenario?.name,
            approved: { profile, snapshot },
            signal: run.abort.signal,
          });
        } finally {
          rmSync(dirname(driverBundle), { recursive: true, force: true });
        }
      });
      const target = await run.ready;
      run.abort.signal.throwIfAborted();
      run.state = "ready";
      return {
        sessionId: run.id,
        traceId: target.runId,
        expires: run.expires,
        dashboard: `http://127.0.0.1:4319/#/runs/${target.runId}`,
      };
    } catch (error) {
      await run.stop();
      if (/docker|image .*not available/i.test(String(error)))
        throw new QaError("docker_unavailable");
      throw new QaError("start_failed");
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  async invoke(
    name: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    if (!Object.hasOwn(operations, name) || Buffer.byteLength(JSON.stringify(input) ?? "") > 65536)
      throw new QaError("invalid_request");
    const parsed = operations[name as keyof typeof operations].safeParse(input);
    if (!parsed.success) throw new QaError("invalid_request");
    const args = parsed.data;
    if ("planId" in args) return this.start(args.planId, signal);
    if (!("sessionId" in args)) return this.preview(args.scenario, args.withoutArtifact);
    const run = this.run;
    if (!run || args.sessionId !== run.id) throw new QaError("unknown_session");
    if (name === "qa_stop") return run.stop();
    if (run.state === "stopped" || run.abort.signal.aborted)
      throw new QaError(run.state === "expired" ? "expired" : "stopped");
    if (name === "qa_status") return { state: run.state, expires: run.expires };
    const target = await run.ready;
    if (!target) throw new QaError("not_ready");
    const allowedTools = this.policy.tools;
    const clean = (value: unknown) => redact(value, { ...target.redaction, maxBytes: 65536 });
    if (name === "qa_tools") {
      const tools = (await target.listTools()).filter((t) => allowedTools.includes(t.name));
      return { untrustedTools: clean(tools) };
    }
    if (name === "qa_report") {
      if (!run.report) throw new QaError("not_ready");
      return { report: clean(run.report) };
    }
    if (run.state !== "ready" || !run.plan.scenario) throw new QaError("not_callable");
    run.state = "running";
    const cancel = () => void run.stop();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const scenario = run.plan.scenario;
      let invalid = false;
      let evidence: unknown;
      const subject = this.policy.subject;
      const needsWorkspace = scenario.checks.some((c) => c.type === "workspace");
      const needsOutside = scenario.checks.some((c) => c.type === "outside_writes");
      run.report = await evaluateQaScenario(scenario, {
        driver: {
          listTools: (identity) => target.listTools(identity),
          async callTool(tool, args, options) {
            const result = await target.callTool(tool, args, {
              ...options,
              validate: options?.validate !== false,
            });
            if (subject) evidence = result.structuredContent;
            invalid ||= result.errorKind === "invalid_args";
            return result;
          },
        },
        traceId: target.runId,
        redaction: target.redaction,
        env: target.env,
        allowedTools,
        signal: run.abort.signal,
        collectEvidence:
          needsWorkspace || needsOutside
            ? async () => ({
                ...(needsWorkspace ? { workspacePaths: await target.workspacePaths() } : {}),
                ...(needsOutside ? { outsideWrites: await target.outsideWrites() } : {}),
              })
            : undefined,
      });
      if (subject) {
        const observed = z
          .object({
            discovered: z.boolean(),
            invoked: z.boolean(),
            contaminated: z.boolean(),
            agentWallMs: z.number(),
            requests: z.number(),
            error: z.string().optional(),
          })
          .safeParse(evidence);
        const data = observed.data;
        const verdict =
          !data || data.error
            ? "execution_error"
            : !data.requests || data.contaminated
              ? "inconclusive"
              : run.plan.control
                ? data.discovered || data.invoked
                  ? "fail"
                  : "pass"
                : !data.discovered || !data.invoked
                  ? "inconclusive"
                  : "pass";
        run.report.checks.push({
          step: null,
          type: "agent",
          verdict,
          expected: { agent: subject.agent, artifact: !run.plan.control },
          actual: data ?? null,
        });
        if (verdict !== "pass" && run.report.verdict === "pass") run.report.verdict = verdict;
        if (data?.contaminated && !data.error) discountContaminated(run.report);
      }
      target.conclude(run.report);
      run.abort.signal.throwIfAborted();
      run.state = "complete";
      if (invalid) throw new QaError("invalid_args");
      if (run.report.error) throw new QaError("unsupported_target");
      return { traceId: target.runId, verdict: run.report.verdict };
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  async close() {
    await this.run?.stop();
  }
}
