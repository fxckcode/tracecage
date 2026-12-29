import { closeSync, openSync, readSync } from "node:fs";
import {
  type QaInput,
  type QaSession,
  openQaSession,
  qaInputSchema,
  redact,
} from "@tracecage/core";
import { buildQaDriverBundle } from "@tracecage/gateway";

const MAX_INPUT_BYTES = 64 * 1024;

/** Reads the step list from a file, or stdin for "-", never past the size limit. */
export function readQaInput(source: string): QaInput {
  const fd = source === "-" ? 0 : openSync(source, "r");
  const buffer = Buffer.alloc(MAX_INPUT_BYTES + 1);
  let length = 0;
  try {
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
  } finally {
    if (source !== "-") closeSync(fd);
  }
  if (length > MAX_INPUT_BYTES) throw new Error(`QA input exceeds ${MAX_INPUT_BYTES} bytes`);
  const parsed = qaInputSchema.safeParse(JSON.parse(buffer.subarray(0, length).toString("utf8")));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid QA input: ${issues.join("; ")}`);
  }
  return parsed.data;
}

export interface QaCommandOptions {
  root: string;
  profile: string;
  input?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

/** Runs the whole step list in one session and returns a redacted, printable report. */
export async function runQa(options: QaCommandOptions) {
  const input = options.input ? readQaInput(options.input) : { steps: [] };
  let session: QaSession | undefined;
  try {
    session = await openQaSession({
      root: options.root,
      profile: options.profile,
      driverBundle: await buildQaDriverBundle(),
      home: options.env?.TRACECAGE_HOME,
      signal: options.signal,
    });
    const tools = await session.listTools();
    const results = [];
    let failed = false;
    for (const step of input.steps) {
      const result = await session.callTool(step.tool, step.args, {
        timeoutMs: step.timeout_ms,
        identity: step.as,
      });
      const { rawError: _, ...printable } = result;
      results.push({ tool: step.tool, ...printable });
      failed ||= result.protocolError !== undefined;
    }
    // Truncating would break the report; the sandbox output is already bounded.
    const report = redact(
      { runId: session.runId, snapshot: session.snapshotId, tools, results },
      { ...session.redaction, maxBytes: Number.POSITIVE_INFINITY },
    );
    return { report, failed };
  } finally {
    await session?.close();
  }
}
