import { expect, test } from "bun:test";
import { readFrontmatter } from "../src/qa/frontmatter.js";

test("a byte order mark does not hide frontmatter keys", () => {
  expect(readFrontmatter("\uFEFF---\nhooks: {}\n---\nbody")).toEqual({ hooks: {} });
});
