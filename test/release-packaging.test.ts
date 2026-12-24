import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createProgram } from "../packages/cli/src/index.js";

const ROOT = resolve(import.meta.dir, "..");

function readJson<T = Record<string, unknown>>(relPath: string): T {
  return JSON.parse(readFileSync(resolve(ROOT, relPath), "utf8")) as T;
}

describe("publishable CLI packaging and version sync", () => {
  test("packages/cli is configured as publishable npm package tracecage", () => {
    const cliPkg = readJson<{
      name: string;
      version: string;
      private?: boolean;
      bin?: Record<string, string>;
      files?: string[];
      dependencies?: Record<string, string>;
    }>("packages/cli/package.json");

    expect(cliPkg.name).toBe("tracecage");
    expect(cliPkg.private).toBeUndefined();
    expect(cliPkg.bin?.tracecage).toBe("./dist/cli.js");
    expect(cliPkg.files).toContain("dist");
    for (const [dep, spec] of Object.entries(cliPkg.dependencies ?? {})) {
      expect(spec.startsWith("workspace:")).toBe(false);
      expect(dep).toBeTruthy();
    }
    expect(createProgram().version()).toBe(cliPkg.version);
  });

  test("all package versions and release-please manifest are synchronized", () => {
    const manifest = readJson<Record<string, string>>(".github/release-please-manifest.json");
    const expected = manifest["."];
    expect(expected).toMatch(/^\d+\.\d+\.\d+$/);

    const paths = [
      "package.json",
      "packages/cli/package.json",
      "packages/core/package.json",
      "packages/dashboard/package.json",
      "packages/gateway/package.json",
    ];
    for (const rel of paths) {
      const pkg = readJson<{ version?: string }>(rel);
      expect(pkg.version).toBe(expected);
    }

    const config = readJson<{
      "release-type": string;
      packages: { ".": { "extra-files": Array<{ path: string; jsonpath: string }> } };
    }>(".github/release-please-config.json");
    expect(config["release-type"]).toBe("node");
    const extraPaths = config.packages["."]["extra-files"].map((entry) => entry.path);
    for (const rel of paths.slice(1)) {
      expect(extraPaths).toContain(rel);
    }
  });
});
