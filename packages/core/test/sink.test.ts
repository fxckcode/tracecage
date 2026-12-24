import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CompositeTraceSink,
  FileTraceSink,
  type RunRecord,
  SqliteTraceSink,
  type TraceStore,
  openTraceStore,
} from "../src/index.js";

const dirs: string[] = [];
function tempStore(): { store: TraceStore; home: string } {
  const home = mkdtempSync(join(tmpdir(), "tracecage-sink-"));
  dirs.push(home);
  return { store: openTraceStore({ home }), home };
}

function record(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run-1",
    agent: "claude",
    scenarioName: "echo-smoke",
    prompt: "hi",
    status: "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    workspaceSrc: "/tmp/ws",
    ...overrides,
  };
}

afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop() as string;
    for (let i = 0; i < 10; i++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  }
});

describe("SqliteTraceSink", () => {
  test("creates the run on first sight and finishes it on the terminal saveRun", () => {
    const { store } = tempStore();
    const sink = new SqliteTraceSink(store);
    sink.saveRun(record());
    const created = store.getRun("run-1");
    expect(created?.status).toBe("running");
    expect(created?.startedAt).toBe(Date.parse("2026-01-01T00:00:00.000Z"));

    sink.saveRun(
      record({ status: "success", exitCode: 0, finishedAt: "2026-01-01T00:00:05.000Z" }),
    );
    const done = store.getRun("run-1");
    expect(done?.status).toBe("success");
    expect(done?.exitCode).toBe(0);
    expect(done?.finishedAt).toBe(Date.parse("2026-01-01T00:00:05.000Z"));
    store.close();
  });

  test("maps a failed run to the container error class", () => {
    const { store } = tempStore();
    const sink = new SqliteTraceSink(store);
    sink.saveRun(record({ status: "error", exitCode: 1 }));
    const run = store.getRun("run-1");
    expect(run?.status).toBe("error");
    expect(run?.errorClass).toBe("container");
    store.close();
  });

  test("keeps the first terminal state when saveRun repeats", () => {
    const { store } = tempStore();
    const sink = new SqliteTraceSink(store);
    sink.saveRun(record({ status: "success", exitCode: 0 }));
    sink.saveRun(record({ status: "error", exitCode: 1 }));
    expect(store.getRun("run-1")?.status).toBe("success");
    store.close();
  });

  test("persists invocations with ISO createdAt converted to ms", () => {
    const { store } = tempStore();
    const sink = new SqliteTraceSink(store);
    sink.saveRun(record());
    sink.saveInvocation("run-1", {
      serverName: "ref-stdio",
      transport: "stdio",
      method: "tools/call",
      toolName: "echo",
      args: { text: "hi" },
      response: { ok: true },
      latencyMs: 12.5,
      status: "ok",
      errorClass: null,
      createdAt: "2026-01-01T00:00:01.500Z",
    });
    const [inv] = store.listInvocations("run-1");
    expect(inv?.createdAt).toBe(Date.parse("2026-01-01T00:00:01.500Z"));
    expect(inv?.toolName).toBe("echo");
    store.close();
  });

  test("derives file statuses from the unified patch", () => {
    const { store } = tempStore();
    const sink = new SqliteTraceSink(store);
    sink.saveRun(record());
    const patch = [
      "diff --git a/added.txt b/added.txt",
      "new file mode 100644",
      "index 0000000..3b18e51",
      "--- /dev/null",
      "+++ b/added.txt",
      "@@ -0,0 +1 @@",
      "+new",
      "diff --git a/deleted.txt b/deleted.txt",
      "deleted file mode 100644",
      "index 3b18e51..0000000",
      "--- a/deleted.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-old",
      "diff --git a/modified.txt b/modified.txt",
      "index 1111111..2222222 100644",
      "--- a/modified.txt",
      "+++ b/modified.txt",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
    ].join("\n");
    sink.saveDiff("run-1", { filesAdded: 1, filesModified: 1, filesDeleted: 1, patch });
    const diff = store.getDiff("run-1");
    expect(diff?.filesAdded).toBe(1);
    expect(diff?.filesModified).toBe(1);
    expect(diff?.filesDeleted).toBe(1);
    expect(diff?.files).toEqual([
      { path: "added.txt", status: "added" },
      { path: "deleted.txt", status: "deleted" },
      { path: "modified.txt", status: "modified" },
    ]);
    store.close();
  });

  test("stores output chunks as run events", () => {
    const { store } = tempStore();
    const sink = new SqliteTraceSink(store);
    sink.saveRun(record());
    sink.saveEvent?.("run-1", { type: "stdout", message: "hello\n" });
    sink.saveEvent?.("run-1", { type: "stderr", message: "oops\n" });
    const events = store.listEvents("run-1");
    expect(events.map((e) => e.type)).toEqual(["stdout", "stderr"]);
    store.close();
  });
});

describe("CompositeTraceSink", () => {
  test("fans out to every sink and delegates runDir", () => {
    const { store, home } = tempStore();
    const files = new FileTraceSink(home);
    const sink = new CompositeTraceSink([files, new SqliteTraceSink(store)]);
    sink.saveRun(record());
    sink.saveRun(record({ status: "success", exitCode: 0 }));
    sink.saveEvent?.("run-1", { type: "stdout", message: "x" });
    expect(store.getRun("run-1")?.status).toBe("success");
    expect(store.listEvents("run-1")).toHaveLength(1);
    expect(sink.runDir?.("run-1")).toBe(files.runDir("run-1"));
    store.close();
  });
});
