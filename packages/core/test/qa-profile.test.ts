import { describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findUnpinnedPackageRunner,
  loadQaConfig,
  loadQaProfile,
  takeSnapshot,
} from "../src/index.js";

function project(files: Record<string, string> = {}, include = "[server.mjs, src]") {
  const root = mkdtempSync(join(tmpdir(), "tracecage-qa-"));
  const all = {
    "tracecage.qa.yaml": `version: 1
profiles:
  default:
    target: { command: node, args: [server.mjs] }
    include: ${include}
`,
    "server.mjs": "// server\n",
    "src/a.txt": "a\n",
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const paths = (root: string) =>
  takeSnapshot(root, loadQaProfile(root, "default").include).files.map((f) => f.path);

describe("loadQaProfile", () => {
  test("applies bounded defaults", () => {
    const profile = loadQaProfile(project(), "default");
    expect(profile.image).toBe("tracecage/base");
    expect(profile.limits).toEqual({
      lifetime_seconds: 300,
      call_timeout_seconds: 30,
      max_calls: 100,
    });
  });

  test("names the available profiles when one is unknown", () => {
    expect(() => loadQaProfile(project(), "nope")).toThrow('"nope" (available: default)');
  });

  test.each(["network: open", "volumes: ['/:/host']", "target: { url: 'http://x' }"])(
    "rejects unsafe configuration: %s",
    (line) => {
      const root = project({
        "tracecage.qa.yaml": `version: 1
profiles:
  default:
    include: [server.mjs]
    target: { command: node }
    ${line}
`,
      });
      expect(() => loadQaProfile(root, "default")).toThrow("tracecage.qa.yaml");
    },
  );
});

describe("takeSnapshot", () => {
  test("takes approved inputs only and excludes secrets and VCS metadata", () => {
    const root = project({
      "src/.env": "TOKEN=x\n",
      "src/.git/config": "x",
      "src/id_rsa": "x",
      "src/deploy.pem": "x",
      "src/.npmrc": "x",
      "unrelated.txt": "x",
    });
    expect(paths(root)).toEqual(["server.mjs", "src/a.txt"]);
  });

  test("skips the link-only node_modules/.bin directory", () => {
    const root = project({ "node_modules/dep/index.js": "x", "node_modules/.bin/dep": "x" });
    expect(takeSnapshot(root, ["node_modules"]).files.map((f) => f.path)).toEqual([
      "node_modules/dep/index.js",
    ]);
  });

  test("identifies the snapshot by content", () => {
    const root = project();
    const include = ["server.mjs", "src"];
    const first = takeSnapshot(root, include).id;
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(takeSnapshot(root, include).id).toBe(first);
    writeFileSync(join(root, "src/a.txt"), "b\n");
    expect(takeSnapshot(root, include).id).not.toBe(first);
  });

  test.each(["../outside", "/etc/passwd", "C:/Windows", "src/../../x", "src/.env"])(
    "rejects %s",
    (entry) => {
      expect(() => takeSnapshot(project({ "src/.env": "x" }), [entry])).toThrow(entry);
    },
  );

  // Where 8.3 names are enabled, these open the file or directory under its real name.
  test.skipIf(process.platform !== "win32").each(["ENV~1", "env~1", "GIT~1/config", "NPMRC~1"])(
    "rejects the short alias %s of an excluded path",
    (alias) => {
      const root = project({ ".env": "x", ".git/config": "x", ".npmrc": "x" });
      expect(() => takeSnapshot(root, ["server.mjs", alias])).toThrow(alias);
    },
  );

  test("excludes direnv files", () => {
    expect(paths(project({ "src/.envrc": "export TOKEN=x\n" }))).toEqual([
      "server.mjs",
      "src/a.txt",
    ]);
  });

  test("reports a missing input", () => {
    expect(() => takeSnapshot(project(), ["gone.js"])).toThrow("gone.js");
  });

  test("rejects a link that escapes the root", () => {
    const root = project();
    // A junction needs no privilege on Windows; elsewhere this is a plain symlink.
    symlinkSync(mkdtempSync(join(tmpdir(), "tracecage-out-")), join(root, "src/out"), "junction");
    expect(() => takeSnapshot(root, ["src"])).toThrow("link");
    expect(() => takeSnapshot(root, ["src/out"])).toThrow("link");
  });

  test("rejects a hard link", () => {
    const root = project();
    linkSync(join(root, "server.mjs"), join(root, "src/hard"));
    expect(() => takeSnapshot(root, ["src"])).toThrow("link");
  });

  test("rejects oversize inputs", () => {
    const root = project({ "src/big": "x".repeat(6 * 1024 * 1024) });
    expect(() => takeSnapshot(root, ["src"])).toThrow("too large");
  });
});

test("a malformed target url is a config error, not a crash", () => {
  const root = mkdtempSync(join(tmpdir(), "tracecage-qa-url-"));
  writeFileSync(
    join(root, "tracecage.qa.yaml"),
    'version: 1\nprofiles:\n  a:\n    include: [x]\n    target: { command: node, url: "not a url" }\n',
  );
  expect(() => loadQaConfig(root)).toThrow("Invalid config");
});

describe("unpinned package runners", () => {
  test.each([
    ["npx pkg", "{ command: npx, args: [some-mcp] }"],
    ["npx -y @scope/pkg", "{ command: npx, args: [-y, '@scope/pkg'] }"],
    ["npx pkg@latest", "{ command: npx, args: ['some-mcp@latest'] }"],
    ["npx pkg@^1.0.0", "{ command: npx, args: ['some-mcp@^1.0.0'] }"],
    ["bunx", "{ command: bunx, args: [some-mcp] }"],
    ["pnpx", "{ command: pnpx, args: [some-mcp] }"],
    ["npm exec", "{ command: npm, args: [exec, some-mcp] }"],
    ["pnpm dlx", "{ command: pnpm, args: [dlx, some-mcp] }"],
    ["yarn dlx", "{ command: yarn, args: [dlx, some-mcp] }"],
    ["uvx", "{ command: uvx, args: [mcp-server] }"],
    ["uv tool run", "{ command: uv, args: [tool, run, mcp-server] }"],
  ])("rejects unpinned %s in target", (_label, target) => {
    const root = project({
      "tracecage.qa.yaml": `version: 1
profiles:
  default:
    include: [server.mjs]
    target: ${target}
`,
    });
    expect(() => loadQaProfile(root, "default")).toThrow("unpinned package runner");
  });

  test("rejects unpinned package runner in prepare", () => {
    const root = project({
      "tracecage.qa.yaml": `version: 1
profiles:
  default:
    include: [server.mjs]
    prepare: [npx, -y, typescript]
    target: { command: node, args: [server.mjs] }
`,
    });
    expect(() => loadQaProfile(root, "default")).toThrow("unpinned package runner");
  });

  test.each([
    ["npx @scope/pkg@1.2.3", "{ command: npx, args: ['@scope/pkg@1.2.3'] }"],
    ["npx pkg@0.6.2-beta.1", "{ command: npx, args: ['some-mcp@0.6.2-beta.1'] }"],
    ["npx --no-install eslint", "{ command: npx, args: ['--no-install', eslint] }"],
    ["npx ./local.mjs", "{ command: npx, args: ['./local.mjs'] }"],
    ["uvx mcp-server==1.0.0", "{ command: uvx, args: ['mcp-server==1.0.0'] }"],
    ["node server.mjs", "{ command: node, args: [server.mjs] }"],
  ])("allows %s", (_label, target) => {
    const root = project({
      "tracecage.qa.yaml": `version: 1
profiles:
  default:
    include: [server.mjs]
    target: ${target}
`,
    });
    expect(loadQaProfile(root, "default").include).toEqual(["server.mjs"]);
  });
});

test("package runners are found behind launchers and leading flags", () => {
  for (const [command, ...args] of [
    ["bun", "x", "some-mcp"],
    ["cmd", "/c", "npx", "some-mcp"],
    ["npm", "--yes", "exec", "some-mcp"],
    ["pnpm", "--silent", "dlx", "some-mcp"],
    ["sh", "-c", "cd app && npx some-mcp"],
    ["env", "A=1", "uvx", "some-mcp"],
    ["env", "-u", "NAME", "npx", "some-mcp"],
    ["sh", "-c", "FOO=1 exec npx some-mcp"],
    ["npm", "--loglevel", "silent", "exec", "some-mcp"],
    ["uvx", "some-mcp@latest"],
  ] as [string, ...string[]][]) {
    expect(findUnpinnedPackageRunner(command, args)).toContain("some-mcp");
  }
  for (const [command, ...args] of [
    ["cmd", "/c", "npx", "-y", "some-mcp@1.2.3"],
    ["uvx", "ruff@0.3.0"],
    ["sh", "-c", "npx 'some-mcp@1.2.3'"],
    ["uvx", "--default-index", "https://example.test/simple", "ruff==0.3.0"],
    ["uv", "tool", "run", "ruff@0.3.0"],
    ["npx", "--no-install", "tsc"],
    ["npx", "--no", "tsc"],
    ["sh", "-c", "node build.mjs"],
    ["pnpm", "run", "dlx"],
  ] as [string, ...string[]][]) {
    expect(findUnpinnedPackageRunner(command, args)).toBeUndefined();
  }
});
