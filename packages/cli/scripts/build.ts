import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

const cliDir = resolve(import.meta.dir, "..");
const repoRoot = resolve(cliDir, "../..");
const distDir = join(cliDir, "dist");
const dashboardDist = join(repoRoot, "packages/dashboard/dist");
const gatewayEntry = join(repoRoot, "packages/gateway/src/main.ts");
const egressProxy = join(repoRoot, "packages/core/src/sandbox/egress-proxy.mjs");
const dockerDir = join(repoRoot, "docker");

if (!existsSync(join(dashboardDist, "index.html"))) {
  throw new Error(
    "Dashboard UI must be built before building the CLI: run `bun run --filter @tracecage/dashboard build`",
  );
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

const cliResult = await Bun.build({
  entrypoints: [join(cliDir, "src/bin.ts")],
  outdir: distDir,
  naming: "cli.js",
  target: "bun",
  format: "esm",
});
if (!cliResult.success) {
  for (const log of cliResult.logs) console.error(log);
  throw new Error("CLI build failed");
}

const cliOut = join(distDir, "cli.js");
const rawCli = readFileSync(cliOut, "utf8");
const withoutShebang = rawCli.replace(/^#!.*\r?\n/, "");
writeFileSync(cliOut, `#!/usr/bin/env bun\n${withoutShebang}`);
chmodSync(cliOut, 0o755);

const gatewayResult = await Bun.build({
  entrypoints: [gatewayEntry],
  outdir: distDir,
  naming: "gateway.mjs",
  target: "node",
  format: "esm",
});
if (!gatewayResult.success) {
  for (const log of gatewayResult.logs) console.error(log);
  throw new Error("Gateway build failed");
}

copyFileSync(egressProxy, join(distDir, "egress-proxy.mjs"));
cpSync(dashboardDist, join(distDir, "dashboard"), { recursive: true });

for (const name of ["base", "claude", "codex", "opencode", "agy"]) {
  cpSync(join(dockerDir, name), join(distDir, "docker", name), { recursive: true });
}

console.log(`Built publishable tracecage CLI into ${distDir}`);
