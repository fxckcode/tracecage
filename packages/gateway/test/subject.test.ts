import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { QaSubject } from "@tracecage/core";
import { subjectTransport } from "../src/subject.js";

const marker = "MARKER_PROBE_123";
// A stand-in CLI that posts the given request bodies to the local scripted model.
const cli = (bodies: unknown[]) => `
for (const body of ${JSON.stringify(bodies)})
  await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", body: JSON.stringify(body) });
`;

async function observe(prompt: string, contents: string[]) {
  const subject: QaSubject = {
    agent: "claude",
    api: "anthropic",
    skill: "probe-skill",
    marker,
    command: [
      process.execPath,
      "-e",
      cli(contents.map((content) => ({ messages: [{ role: "user", content }] }))),
    ],
    config: [],
  };
  const client = new Client({ name: "test", version: "1" });
  await client.connect(await subjectTransport(subject));
  try {
    const result = await client.callTool({ name: "observe", arguments: { prompt } });
    return result.structuredContent;
  } finally {
    await client.close();
  }
}

test("a marker that appears only after the action counts as invoked", async () => {
  expect(await observe("Run the proof", ["- probe-skill: proof", marker])).toMatchObject({
    discovered: true,
    invoked: true,
    contaminated: false,
  });
});

test("a marker already in the first request without the action is not an invocation", async () => {
  expect(await observe("Run the proof", [`- probe-skill: proof ${marker}`, marker])).toMatchObject({
    invoked: false,
    contaminated: true,
  });
});

test("a path that contains the skill name is not an invocation", async () => {
  expect(
    await observe("Check skills/probe-skill", [`- probe-skill: proof ${marker}`]),
  ).toMatchObject({ invoked: false, contaminated: true });
});

test("an explicit invocation in the prompt may load the body in the first request", async () => {
  expect(await observe("Run /probe-skill", [`- probe-skill: proof ${marker}`])).toMatchObject({
    invoked: true,
    contaminated: false,
  });
});
