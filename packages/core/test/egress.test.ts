import { expect, test } from "bun:test";
import type { Docker } from "../src/index.js";
import { startEgress } from "../src/sandbox/egress.js";

const createArgsFor = async (allow: string[]) => {
  let created: string[] = [];
  const docker: Docker = async (args) => {
    if (args[0] === "create") created = args;
    return { exitCode: 0, stdout: "ready", stderr: "" };
  };
  await startEgress({ runId: "r", image: "i", allow }, docker);
  return created;
};

test("the proxy can resolve the host only when the allowlist names it", async () => {
  const alias = "host.docker.internal:host-gateway";
  expect(await createArgsFor(["host.docker.internal:8787"])).toContain(alias);
  expect(await createArgsFor(["host.docker.internal"])).toContain(alias);
  expect(await createArgsFor(["example.com:443"])).not.toContain(alias);
});
