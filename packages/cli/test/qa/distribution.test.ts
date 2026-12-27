import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { QA_CODES } from "../../src/qa/errors.js";

test("every error code is documented", async () => {
  const docs = await Bun.file(
    resolve(import.meta.dir, "../../../../docs/qa-controllers.md"),
  ).text();
  for (const code of QA_CODES) expect(docs).toContain(`| \`${code}\` |`);
});

const root = resolve(import.meta.dir, "../../../../integrations/tracecage");
test("native manifests share a single skill and one local stdio registration", async () => {
  const read = (file: string) => Bun.file(resolve(root, file)).json();
  for (const [file, native] of [
    ["plugin", ".claude-plugin/plugin"],
    ["mcp", ".mcp"],
  ] as const) {
    const { $schema, ...common } = await read(`${file}.json`);
    expect($schema).toBe(`https://agent-plugins.org/schemas/1.0.0/${file}.schema.json`);
    expect(await read(`${native}.json`)).toEqual(common);
  }
  expect((await read("mcp.json")).mcpServers).toEqual({
    tracecage: { type: "stdio", command: "tracecage", args: ["mcp"] },
  });
  const files = Array.from(new Bun.Glob("**/SKILL.md").scanSync({ cwd: root }), (file) =>
    file.replaceAll("\\", "/"),
  );
  expect(files).toEqual(["skills/tracecage-qa/SKILL.md"]);
  const skill = await Bun.file(resolve(root, files[0] as string)).text();
  expect(skill).toStartWith("---\nname: tracecage-qa\ndescription:");
  expect(skill).toContain("qa_stop in finally");
});
