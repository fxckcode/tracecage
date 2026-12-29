import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { z } from "zod";
import type { QaProfile } from "../../config.js";
import { type RedactionOptions, redact } from "../../redact.js";
import { type Attach, dockerAttach } from "../../sandbox/attach.js";
import { type Docker, dockerCli, dockerOk } from "../../sandbox/docker.js";
import { HARDENING } from "../../sandbox/sandbox.js";
import { type TraceStore, openTraceStore } from "../../storage/index.js";
import { CompositeTraceSink, SqliteTraceSink } from "../../storage/sink.js";
import { FileTraceSink, type RunRecord, type TraceSink, traceHome } from "../../trace.js";
import type { QaResult } from "../scenario/evaluate.js";
import type { QaCallOptions, QaCallResult, QaDriver, QaToolInfo } from "../types.js";
import { loadQaProfile } from "./profile.js";
import type { DriverMessage, DriverRequest } from "./protocol.js";
import { takeSnapshot } from "./snapshot.js";

const EXPIRY_LABEL = "tracecage.qa.expires";
const MAX_SESSIONS = 4;
const MAX_ARGS_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_CHARS = 64 * 1024;
/** How long after its deadline the container kills itself, if the host is gone. */
const BACKSTOP_SECONDS = 30;

export interface OpenQaSessionOptions {
  /** The project root the caller authorizes; nothing outside it is read. */
  root: string;
  profile: string;
  /** Names the run in the trace; the profile name when there is no scenario. */
  scenario?: string;
  /** Trusted, frozen inputs prepared by a controller. */
  subject?: import("./protocol.js").QaSubject;
  approved?: { profile: QaProfile; snapshot: import("./snapshot.js").Snapshot };
  /** Host path of the bundled in-container driver (`buildQaDriverBundle`). */
  driverBundle: string;
  /** Trace store directory; defaults to TRACECAGE_HOME. */
  home?: string;
  /** Aborting cancels the operation in flight and releases the session. */
  signal?: AbortSignal;
  docker?: Docker;
  attach?: Attach;
  /** How long the driver may overrun a deadline before the session is killed. */
  graceMs?: number;
}

export interface QaSession extends QaDriver {
  workspacePaths(): Promise<{ added: string[]; modified: string[]; deleted: string[] }>;
  outsideWrites(): Promise<{ added: string[]; modified: string[]; deleted: string[] } | undefined>;
  readonly runId: string;
  readonly snapshotId: string;
  /** Target and identity env var values keyed by variable name (used by `no_env_leak`). */
  readonly env: Record<string, string[]>;
  /** What this session masks: the profile's rules and its `target.env` values. */
  readonly redaction: RedactionOptions;
  /** Records the scenario verdict and its checks, stored when the session closes. */
  conclude(result: QaResult): void;
  /** Stops the target, removes the sandbox and records the final status. Idempotent. */
  close(): Promise<void>;
}

const invocationSchema = z.object({
  serverName: z.string(),
  transport: z.enum(["stdio", "streamable_http", "sse"]),
  method: z.string(),
  toolName: z.string().optional(),
  args: z.unknown().optional(),
  response: z.unknown().optional(),
  latencyMs: z.number(),
  status: z.enum(["ok", "error"]),
  errorClass: z.enum(["transport", "json_rpc", "tool"]).nullable(),
  errorMessage: z.string().optional(),
  createdAt: z.string(),
});

function createArgs(
  name: string,
  profile: QaProfile,
  expires: number,
  bundleBytes: number,
  agent = false,
) {
  const tmpfs = (path: string, size: string) => [
    "--tmpfs",
    `${path}:rw,exec,uid=1000,gid=1000,size=${size}`,
  ];
  return [
    "create",
    "--name",
    name,
    "--label",
    `${EXPIRY_LABEL}=${expires}`,
    "-i",
    "--init",
    "--pull",
    "never",
    ...HARDENING,
    "--user",
    "1000:1000",
    "--network",
    "none",
    "--read-only",
    // Everything writable lives in memory, so it is bounded and disappears with the container.
    ...tmpfs("/workspace", "256m"),
    ...tmpfs("/tmp", "64m"),
    ...tmpfs("/home/node", "64m"),
    ...(agent ? tmpfs("/tracecage/agent", "64m") : []),
    "--memory",
    agent ? "1536m" : "512m",
    "--memory-swap",
    agent ? "1536m" : "512m",
    "--cpus",
    "1",
    "--pids-limit",
    "256",
    // Target output must not accumulate in Docker's logs.
    "--log-driver",
    "none",
    "-w",
    "/workspace",
    "--entrypoint",
    "timeout",
    profile.image,
    "-s",
    "KILL",
    String(profile.limits.lifetime_seconds + BACKSTOP_SECONDS),
    "sh",
    "-c",
    // The driver arrives on stdin ahead of the protocol: a read-only container takes no `cp`.
    'head -c "$1" > /tmp/qa-driver.mjs && exec node /tmp/qa-driver.mjs',
    "sh",
    String(bundleBytes),
  ];
}

/** Removes containers left by hosts that died, and returns how many sessions are still live. */
async function reap(docker: Docker, store: TraceStore): Promise<number> {
  const format = `{{.Names}}|{{.Label "${EXPIRY_LABEL}"}}|{{.State}}`;
  const list = await dockerOk(docker, [
    "ps",
    "-a",
    "--filter",
    `label=${EXPIRY_LABEL}`,
    "--format",
    format,
  ]);
  let live = 0;
  for (const line of list.stdout.split("\n").filter(Boolean)) {
    const [name = "", expires, state] = line.trim().split("|");
    if (Number(expires) > Date.now()) {
      // A dead host leaves a stopped container behind; it holds no slot while it waits.
      if (state !== "exited") live++;
      continue;
    }
    await docker(["rm", "-f", "-v", name]);
    const runId = name.replace(/^tracecage-/, "");
    if (store.getRun(runId)?.status === "running") {
      store.finishRun(runId, {
        status: "error",
        errorClass: "container",
        errorMessage: "stale QA session reaped",
      });
    }
  }
  return live;
}

interface Pending {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

export async function openQaSession(options: OpenQaSessionOptions): Promise<QaSession> {
  options.signal?.throwIfAborted();
  // Everything is validated before anything is staged or started.
  const profile = options.approved?.profile ?? loadQaProfile(options.root, options.profile);
  const snapshot = options.approved?.snapshot ?? takeSnapshot(options.root, profile.include);
  const driver = readFileSync(options.driverBundle, "utf8");
  const docker = options.docker ?? dockerCli;
  const graceMs = options.graceMs ?? 5000;
  const identities = Object.values(profile.identities ?? {});
  const env: Record<string, string[]> = {};
  for (const source of [profile.target, ...identities]) {
    for (const [key, value] of Object.entries(source.env ?? {})) {
      if (!env[key]) env[key] = [];
      const list = env[key] as string[];
      if (!list.includes(value)) list.push(value);
    }
  }
  const credentials = [profile.target, ...identities].flatMap((source) =>
    Object.values({ ...source.env, ...source.headers }),
  );
  const redaction: RedactionOptions = {
    ...profile.redaction,
    // A token is also masked on its own, without its "Bearer " prefix.
    secrets: credentials.flatMap((value) => {
      const token = /^(?:Bearer|Basic|Token) +(.+)$/i.exec(value)?.[1];
      return token ? [value, token] : [value];
    }),
  };
  const clean = (value: unknown) => redact(value, redaction);
  // Free text is bounded by the caller and must not be swapped for a truncation marker.
  const cleanText = (text: string) =>
    String(redact(text, { ...redaction, maxBytes: Number.POSITIVE_INFINITY }));

  const home = options.home ?? traceHome();
  const store = openTraceStore({ home });
  const sink: TraceSink = new CompositeTraceSink([
    new FileTraceSink(home),
    new SqliteTraceSink(store),
  ]);
  const lifetimeMs = profile.limits.lifetime_seconds * 1000;
  const runId = `qa-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const container = `tracecage-${runId}`;
  const run: RunRecord = {
    id: runId,
    agent: "qa",
    scenarioName: options.scenario ?? options.profile,
    prompt: `${options.subject?.agent ?? "direct"} QA session, profile ${options.profile}, snapshot ${snapshot.id}`,
    status: "running",
    startedAt: new Date().toISOString(),
    workspaceSrc: realpathSync(options.root),
  };
  try {
    if ((await reap(docker, store)) >= MAX_SESSIONS) {
      throw new Error(`${MAX_SESSIONS} QA sessions are already running; close one first`);
    }
    if ((await docker(["image", "inspect", profile.image])).exitCode !== 0) {
      throw new Error(
        `image "${profile.image}" is not available locally and QA sessions never pull. Build it first (tracecage/base: \`docker build -t tracecage/base docker/base\`).`,
      );
    }
    sink.saveRun(run);
    sink.saveEvent?.(runId, {
      type: "snapshot",
      message: `${snapshot.id} (${snapshot.files.length} files)`,
    });
    await dockerOk(
      docker,
      createArgs(
        container,
        profile,
        Date.now() + lifetimeMs,
        Buffer.byteLength(driver),
        !!options.subject,
      ),
    );
  } catch (error) {
    if (store.getRun(runId)) {
      run.status = "error";
      run.errorMessage = String(clean((error as Error).message));
      run.finishedAt = new Date().toISOString();
      sink.saveRun(run);
    }
    store.close();
    throw error;
  }

  const channel = (options.attach ?? dockerAttach)(container);
  const pending = new Map<number, Pending>();
  let nextId = 0;
  let failure: string | undefined;
  let closing: Promise<void> | undefined;
  let stderr = "";
  let recordedLatency: number | undefined;
  let result: QaResult | undefined;

  /** One readable line per check; `expected` and `actual` arrive already redacted. */
  const recordChecks = ({ checks, error }: QaResult) => {
    if (error) sink.saveEvent?.(runId, { type: "qa_check", message: cleanText(error) });
    for (const check of checks) {
      const { verdict, step, type, expected, actual, reason } = check;
      const detail = JSON.stringify({ expected, actual, reason });
      sink.saveEvent?.(runId, {
        type: "qa_check",
        message: `${verdict} ${step ?? "scenario"} ${type} ${cleanText(detail)}`,
      });
    }
  };

  const send = (request: DriverRequest) => channel.write(`${JSON.stringify(request)}\n`);

  const record = (event: unknown) => {
    const parsed = invocationSchema.safeParse(event);
    if (!parsed.success) return;
    const { args, response, errorMessage, ...rest } = parsed.data;
    if (rest.method === "tools/call") recordedLatency = rest.latencyMs;
    // Redacted again here: the sandbox is not trusted to have done it.
    sink.saveInvocation(runId, {
      ...rest,
      args: clean(args),
      response: clean(response),
      errorMessage: errorMessage && String(clean(errorMessage)),
    });
  };

  const receive = (line: string) => {
    let message: DriverMessage;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    if ("event" in message) record(message.event);
    else if ("closed" in message) failure ??= String(clean(message.closed));
    else if (message.ok) pending.get(message.id)?.resolve(message.result);
    else
      pending.get(message.id)?.reject(
        Object.assign(new Error(String(message.error)), {
          kind: message.kind,
          detail: message.detail,
        }),
      );
  };

  const readOutput = async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    let total = 0;
    for await (const chunk of channel.stdout) {
      total += chunk.length;
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      if (total > MAX_OUTPUT_BYTES || buffer.length > MAX_LINE_BYTES) {
        return fail("the sandbox exceeded the output limit");
      }
      for (const line of lines) receive(line);
    }
  };
  const readErrors = async () => {
    const decoder = new TextDecoder();
    for await (const chunk of channel.stderr) {
      stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-MAX_STDERR_CHARS);
    }
  };
  const output = readOutput().catch((error: Error) => fail(error.message));
  const errors = readErrors().catch(() => {});

  const within = (work: Promise<unknown>) => Promise.race([work, Bun.sleep(graceMs)]);

  function close(): Promise<void> {
    closing ??= (async () => {
      clearTimeout(lifetime);
      options.signal?.removeEventListener("abort", cancel);
      for (const waiting of pending.values()) waiting.reject(new Error("the session was closed"));
      channel.end();
      // A failed sandbox is not waited for.
      if (!failure) await within(channel.exited);
      await docker(["rm", "-f", "-v", container]);
      await within(Promise.all([output, errors]));
      channel.kill();
      try {
        if (stderr && !options.approved)
          sink.saveEvent?.(runId, { type: "stderr", message: cleanText(stderr) });
        if (result) recordChecks(result);
        // A session that broke is an error whatever it had judged before.
        const verdict = failure ? undefined : result?.verdict;
        const missed = verdict !== undefined && verdict !== "pass";
        run.status = failure || missed ? "error" : "success";
        run.verdict = verdict;
        const unmet = result?.checks.filter((check) => check.verdict !== "pass").length;
        run.errorMessage = missed
          ? `QA verdict: ${verdict} (${unmet} of ${result?.checks.length} checks did not pass)`
          : failure;
        run.finishedAt = new Date().toISOString();
        sink.saveRun(run);
      } finally {
        store.close();
      }
    })();
    return closing;
  }

  /** Marks the session failed, rejects what is waiting and releases the sandbox. */
  function fail(reason: string): void {
    if (closing) return;
    failure ??= reason;
    for (const waiting of pending.values()) waiting.reject(new Error(reason));
    void close();
  }

  const cancel = () => fail("session cancelled by the caller");
  const lifetime = setTimeout(() => fail("session lifetime expired"), lifetimeMs);
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  void channel.exited.then((code) => {
    // Give buffered output a chance to explain the exit before reporting it.
    void within(output).then(() => fail(`the sandbox exited (code ${code})`));
  });

  async function request(
    message: DriverRequest,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (failure || closing) throw new Error(failure ?? "the session is closed");
    const { id } = message;
    const abort = () => send({ id: nextId++, op: "cancel", target: id });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        timer = setTimeout(
          () => fail(`the sandbox did not answer within ${deadlineMs} ms`),
          deadlineMs + graceMs,
        );
        send(message);
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      pending.delete(id);
    }
  }

  const timeoutMs = profile.limits.call_timeout_seconds * 1000;
  channel.write(driver);
  try {
    await request(
      {
        id: nextId++,
        op: "init",
        files: snapshot.files,
        // Every writable mount of the sandbox except the workspace.
        outsideDirs: options.subject
          ? undefined
          : ["/tmp", "/home/node", "/dev/shm", "/dev/mqueue"],
        subject: options.subject,
        prepare: profile.prepare,
        target: profile.target,
        identities: profile.identities,
        redaction,
        timeoutMs,
      },
      // The prepare step and the handshake each get one timeout.
      timeoutMs * 2,
    );
  } catch (error) {
    failure ??= String(clean((error as Error).message));
    await close();
    options.signal?.throwIfAborted();
    const detail = cleanText(stderr).trim().slice(-2000);
    throw new Error(
      `target failed to start: ${failure}${detail ? `\n${detail}` : ""}\nThe sandbox has no network: add dependencies to the profile's include, or set its image to one that already has them.`,
    );
  }

  // One operation at a time: the target is a single live process with shared state.
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work);
    queue = next.catch(() => {});
    return next;
  };
  let calls = 0;
  const tools = new Map<string, QaToolInfo[]>();

  return {
    runId,
    snapshotId: snapshot.id,
    env,
    redaction,
    close,
    conclude(report) {
      result = report;
    },
    workspacePaths: () =>
      serialized(async () => {
        const paths = z.array(z.string().max(500)).max(1000);
        return z
          .object({ added: paths, modified: paths, deleted: paths })
          .parse(await request({ id: nextId++, op: "workspace", timeoutMs }, timeoutMs));
      }),
    outsideWrites: () =>
      serialized(async () => {
        const raw = await request({ id: nextId++, op: "outside", timeoutMs }, timeoutMs);
        if (raw === null || raw === undefined) return undefined;
        const paths = z.array(z.string().max(500)).max(1000);
        return z.object({ added: paths, modified: paths, deleted: paths }).parse(raw);
      }),
    listTools: (identity) =>
      serialized(async () => {
        const known = tools.get(identity ?? "");
        if (known) return known;
        const listed = (await request(
          { id: nextId++, op: "list", as: identity, timeoutMs },
          timeoutMs,
        )) as QaToolInfo[];
        tools.set(identity ?? "", listed);
        return listed;
      }),
    callTool(name, args, call: QaCallOptions = {}) {
      return serialized(async (): Promise<QaCallResult> => {
        if (Buffer.byteLength(JSON.stringify(args)) > MAX_ARGS_BYTES) {
          throw new Error(`arguments exceed ${MAX_ARGS_BYTES} bytes`);
        }
        if (++calls > profile.limits.max_calls) {
          throw new Error(`call budget of ${profile.limits.max_calls} is exhausted`);
        }
        const deadline = Math.min(call.timeoutMs ?? timeoutMs, timeoutMs);
        const started = performance.now();
        recordedLatency = undefined;
        const latency = () => recordedLatency ?? performance.now() - started;
        try {
          call.signal?.throwIfAborted();
          const result = (await request(
            {
              id: nextId++,
              op: "call",
              as: call.identity,
              validate: call.validate,
              name,
              args,
              timeoutMs: deadline,
            },
            deadline,
            call.signal,
          )) as { isError?: boolean; content?: unknown; structuredContent?: unknown };
          return {
            isError: result?.isError === true,
            content: result?.content,
            structuredContent: result?.structuredContent,
            latencyMs: latency(),
          };
        } catch (error) {
          // A failed session has released its sandbox and stored its evidence on return.
          if (failure) await close();
          return {
            isError: true,
            content: [],
            errorKind: (error as { kind?: QaCallResult["errorKind"] }).kind ?? "execution",
            protocolError: failure ?? String(clean((error as Error).message)),
            rawError: [(error as Error).message, (error as { detail?: string }).detail ?? ""].join(
              "\n",
            ),
            latencyMs: latency(),
          };
        }
      });
    },
  };
}
