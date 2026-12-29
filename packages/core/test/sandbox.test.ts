import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Docker,
  type SandboxSpec,
  createArgs,
  parseDiffOutput,
  runSandbox,
} from "../src/index.js";

const spec: SandboxSpec = {
  runId: "t1",
  image: "img",
  workspace: tmpdir(),
  command: ["agent", "-p", "hi"],
  auth: { volume: "tracecage-auth-claude", path: "/home/node/.claude" },
  timeoutSeconds: 5,
};

describe("createArgs", () => {
  test("mounts only named volumes and drops privileges", () => {
    const args = createArgs(spec, "c", "tracecage-work-t1");
    const mounts = args.filter((_, i) => args[i - 1] === "-v");
    expect(mounts).toEqual([
      "tracecage-work-t1:/workspace",
      "tracecage-auth-claude:/home/node/.claude",
    ]);
    expect(args.join(" ")).not.toContain("docker.sock");
    expect(args).toContain("--cap-drop");
    expect(args.slice(-3)).toEqual(["agent", "-p", "hi"]);
  });

  test("rejects a host path posing as the auth volume", () => {
    const bad = { ...spec, auth: { volume: "/var/run/docker.sock", path: "/x" } };
    expect(() => createArgs(bad, "c", "work")).toThrow("host paths cannot be mounted");
  });
});

describe("parseDiffOutput", () => {
  test("counts added, modified and deleted files and keeps the patch", () => {
    const diff = parseDiffOutput("A\tnew\nM\tkept\nD\told\n---tracecage-patch---\ndiff --git\n");
    expect(diff).toEqual({
      filesAdded: 1,
      filesModified: 1,
      filesDeleted: 1,
      patch: "diff --git\n",
    });
  });
});

describe("runSandbox", () => {
  test("removes containers and volumes when the run fails", async () => {
    const calls: string[] = [];
    const docker: Docker = async (args) => {
      calls.push(args.join(" "));
      const failing = args[0] === "cp";
      return { exitCode: failing ? 1 : 0, stdout: "", stderr: failing ? "boom" : "" };
    };
    await expect(runSandbox(spec, docker)).rejects.toThrow("boom");
    expect(calls.some((c) => c.startsWith("rm -f"))).toBe(true);
    expect(calls).toContain("volume rm -f tracecage-base-t1 tracecage-work-t1");
  });

  test("hardens seed and differ helper containers", async () => {
    const calls: string[][] = [];
    const docker: Docker = async (args) => {
      calls.push([...args]);
      if (args[0] === "run") {
        return { exitCode: 0, stdout: "\n---tracecage-patch---\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    await runSandbox(spec, docker);
    const seed = calls.find((args) => args[0] === "create" && args.includes("tracecage-seed-t1"));
    const differ = calls.find((args) => args[0] === "run" && args.includes("tracecage-diff-t1"));
    for (const helper of [seed, differ]) {
      expect(helper).toBeDefined();
      expect(helper).toContain("--network");
      expect(helper).toContain("none");
      expect(helper).toContain("--cap-drop");
      expect(helper).toContain("ALL");
      expect(helper).toContain("no-new-privileges");
    }
    expect(seed).toContain("CHOWN");
    expect(seed).toContain("FOWNER");
    expect(seed).toContain("DAC_OVERRIDE");
    expect(differ).toContain("DAC_OVERRIDE");
  });
});

const live = process.env.TRACECAGE_DOCKER_TESTS === "1";

describe.skipIf(!live)("runSandbox against Docker", () => {
  test("leaves the host untouched, reports the diff and persists the auth volume", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "tracecage-ws-"));
    writeFileSync(join(workspace, "keep.txt"), "one\n");
    writeFileSync(join(workspace, "gone.txt"), "bye\n");
    writeFileSync(join(workspace, ".gitignore"), "ignored.txt\n");
    mkdirSync(join(workspace, "sub"));
    writeFileSync(join(workspace, "sub", "same.txt"), "same\n");
    const output = mkdtempSync(join(tmpdir(), "tracecage-out-"));
    const volume = `tracecage-test-auth-${Date.now()}`;
    const base: SandboxSpec = {
      runId: `live-${Date.now()}`,
      image: "tracecage/base",
      workspace,
      auth: { volume, path: "/workspace-auth" },
      timeoutSeconds: 60,
      command: [],
    };
    try {
      const first = await runSandbox({
        ...base,
        auth: { volume, path: "/tracecage/out" },
        files: [{ path: "/home/node/.cfg/a.json", content: "{}" }],
        outputDir: output,
        command: [
          "sh",
          "-c",
          "cat /home/node/.cfg/a.json; echo two >> keep.txt; rm gone.txt; echo n > ignored.txt; echo token > /tracecage/out/session; test ! -e /var/run/docker.sock",
        ],
      });
      expect(first.exitCode).toBe(0);
      expect(first.stdout).toContain("{}");
      expect([first.diff.filesAdded, first.diff.filesModified, first.diff.filesDeleted]).toEqual([
        1, 1, 1,
      ]);
      expect(first.diff.patch).toContain("+two");
      expect(readdirSync(workspace).sort()).toEqual([".gitignore", "gone.txt", "keep.txt", "sub"]);
      expect(readFileSync(join(workspace, "keep.txt"), "utf8")).toBe("one\n");
      expect(existsSync(join(output, "session"))).toBe(true);

      const second = await runSandbox({
        ...base,
        runId: `${base.runId}-2`,
        auth: { volume, path: "/tracecage/out" },
        command: ["cat", "/tracecage/out/session"],
      });
      expect(second.stdout).toBe("token\n");

      const slow = await runSandbox({
        ...base,
        runId: `${base.runId}-3`,
        timeoutSeconds: 1,
        auth: undefined,
        command: ["sleep", "30"],
      });
      expect(slow.timedOut).toBe(true);
    } finally {
      Bun.spawnSync(["docker", "volume", "rm", "-f", volume]);
    }
  }, 180_000);
});

describe.skipIf(!live)("egress allowlist", () => {
  test("reaches allowed hosts only, with and without the proxy", async () => {
    const server = Bun.serve({ port: 0, hostname: "0.0.0.0", fetch: () => new Response("pong") });
    const url = `http://host.docker.internal:${server.port}/`;
    const fetching = (target: string) =>
      `fetch("${target}").then(async r=>console.log(r.status, await r.text()),()=>console.log("unreachable"))`;
    try {
      const result = await runSandbox({
        runId: `egress-${Date.now()}`,
        image: "tracecage/base",
        workspace: mkdtempSync(join(tmpdir(), "tracecage-ws-")),
        allowedHosts: [`host.docker.internal:${server.port}`],
        timeoutSeconds: 60,
        command: [
          "sh",
          "-c",
          `node -e '${fetching(url)}'; node -e '${fetching("http://example.com/")}'; NODE_USE_ENV_PROXY=0 node -e '${fetching(url)}'`,
        ],
      });
      expect(result.stdout.split("\n").slice(0, 3)).toEqual([
        "200 pong",
        "unreachable",
        "unreachable",
      ]);
      expect(result.denied).toEqual(["example.com:80"]);
    } finally {
      server.stop(true);
    }
  }, 180_000);
});
