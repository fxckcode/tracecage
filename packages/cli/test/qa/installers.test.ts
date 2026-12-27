import { expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";

import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

// Installs and removes the bundle with each client's own installer, in a throwaway home.
const bundle = resolve(import.meta.dir, "../../../../integrations/tracecage");
const fixtures = resolve(import.meta.dir, "../../../../fixtures/qa");
const live = process.env.TRACECAGE_CLIENT_TESTS === "1";
const entry = {
  name: "tracecage",
  source: { source: "local", path: "./plugins/tracecage" },
  policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
  category: "Productivity",
};

const clients = [
  {
    binary: "claude",
    install: (market: string) => [
      ["plugin", "marketplace", "add", market],
      ["plugin", "install", "tracecage@local"],
    ],
    list: ["plugin", "list"],
    uninstall: ["plugin", "uninstall", "tracecage@local"],
  },
  {
    binary: "codex",
    install: (market: string) => [
      ["plugin", "marketplace", "add", market],
      ["plugin", "add", "tracecage@local"],
    ],
    list: ["mcp", "list"],
    uninstall: ["plugin", "remove", "tracecage@local"],
  },
  {
    binary: "agy",
    install: (market: string) => [["plugin", "install", join(market, "plugins/tracecage")]],
    list: ["plugin", "list"],
    uninstall: ["plugin", "uninstall", "tracecage"],
  },
];

for (const client of clients) {
  const binary = Bun.which(client.binary);
  test.skipIf(!live || !binary)(
    `${client.binary} installs and uninstalls the bundle and leaves the project alone`,
    async () => {
      const home = mkdtempSync(join(tmpdir(), "qa-install-"));
      const project = join(home, "project");
      const market = join(home, "market");
      try {
        cpSync(fixtures, project, { recursive: true });
        cpSync(bundle, join(market, "plugins/tracecage"), { recursive: true });
        for (const [dir, manifest] of [
          [".agents/plugins", { name: "local", plugins: [entry] }],
          [
            ".claude-plugin",
            {
              name: "local",
              owner: { name: "test" },
              plugins: [{ name: "tracecage", source: "./plugins/tracecage" }],
            },
          ],
        ] as const) {
          mkdirSync(join(market, dir), { recursive: true });
          writeFileSync(join(market, dir, "marketplace.json"), JSON.stringify(manifest));
        }
        const snapshot = () =>
          readdirSync(project).map((f) => [f, readFileSync(join(project, f), "utf8")]);
        const before = snapshot();
        const env = {
          PATH: `${home}${delimiter}${process.env.PATH}`,
          HOME: home,
          USERPROFILE: home,
          APPDATA: join(home, "AppData/Roaming"),
          LOCALAPPDATA: join(home, "AppData/Local"),
          XDG_CONFIG_HOME: join(home, ".config"),
          CODEX_HOME: home,
          SystemRoot: process.env.SystemRoot,
          ComSpec: process.env.ComSpec,
          PATHEXT: process.env.PATHEXT,
          DISABLE_AUTOUPDATER: "1",
        };
        const run = async (args: string[]) => {
          const proc = Bun.spawn([String(binary), ...args], {
            cwd: project,
            env,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            timeout: 60000,
          });
          const [exit, stdout, stderr] = await Promise.all([
            proc.exited,
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
          ]);
          expect(exit, `${args.join(" ")}: ${stderr.slice(-300)}`).toBe(0);
          return stdout;
        };
        for (const args of client.install(market)) await run(args);
        expect(await run(client.list)).toContain("tracecage");
        await run(client.uninstall);
        expect(await run(client.list)).not.toMatch(/^\W*tracecage\b/m);
        expect(snapshot()).toEqual(before);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    200000,
  );
}
