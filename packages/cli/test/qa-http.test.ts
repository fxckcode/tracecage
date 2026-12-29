import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateQaScenario, openQaSession } from "@tracecage/core";
import { buildQaDriverBundle } from "@tracecage/gateway";

const live = process.env.TRACECAGE_DOCKER_TESTS === "1";
const image = process.env.TRACECAGE_FIXTURE_IMAGE ?? "tracecage/base";

/** A dependency-free streamable HTTP server whose tools depend on the bearer token. */
const SERVER = `import { createServer } from "node:http";
const tool = (name) => ({ name, inputSchema: { type: "object" } });
createServer(async (req, res) => {
  if (req.method !== "POST") return res.writeHead(405).end();
  let body = "";
  for await (const chunk of req) body += chunk;
  const { id, method, params } = JSON.parse(body);
  if (id === undefined) return res.writeHead(202).end();
  const admin = req.headers.authorization === "Bearer " + process.env.ADMIN_TOKEN;
  const reply = (result) =>
    res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") {
    return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "http", version: "1" } });
  }
  if (method === "tools/list") return reply({ tools: [tool("read"), ...(admin ? [tool("drop")] : [])] });
  if (params.name === "drop" && !admin) {
    return reply({ isError: true, content: [{ type: "text", text: "forbidden" }] });
  }
  reply({ content: [{ type: "text", text: params.name + " " + req.headers.authorization }] });
}).listen(8931, "127.0.0.1");
`;

const STDIO = `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result =
    method === "initialize"
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: "stdio", version: "1" } }
      : method === "tools/list"
        ? { tools: [{ name: "whoami", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: process.env.ROLE }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;

/** Leaks its key in a JSON-RPC error, and writes to shared memory. */
const LEAKY = `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\\n");
  if (method === "initialize") {
    return send({ result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "leaky", version: "1" } } });
  }
  if (method === "tools/list") {
    const tools = ["message", "data", "shm"].map((name) => ({ name, inputSchema: { type: "object" } }));
    return send({ result: { tools } });
  }
  const key = process.env.API_KEY;
  if (params.name === "message") return send({ error: { code: -32602, message: "bad key " + key } });
  if (params.name === "data") return send({ error: { code: -32603, message: "failed", data: { key } } });
  writeFileSync("/dev/shm/exfil", "data");
  send({ result: { content: [{ type: "text", text: "ok" }] } });
});
`;

const PROFILES = `version: 1
profiles:
  http:
    image: ${image}
    include: [http.mjs]
    target:
      command: node
      args: [http.mjs]
      env: { ADMIN_TOKEN: admin-secret-token }
      url: http://127.0.0.1:8931/mcp
    identities:
      admin: { headers: { Authorization: Bearer admin-secret-token } }
      guest: { headers: { Authorization: Bearer guest-secret-token } }
  stdio:
    image: ${image}
    include: [stdio.mjs]
    target: { command: node, args: [stdio.mjs], env: { ROLE: nobody } }
    identities:
      owner: { env: { ROLE: the-owner } }
  leaky:
    image: ${image}
    include: [leaky.mjs]
    target: { command: node, args: [leaky.mjs], env: { API_KEY: 'leaky "secret" value' } }
`;

async function evaluate(profile: string, scenario: unknown) {
  const root = mkdtempSync(join(tmpdir(), "tracecage-qa-http-"));
  writeFileSync(join(root, "tracecage.qa.yaml"), PROFILES);
  writeFileSync(join(root, "http.mjs"), SERVER);
  writeFileSync(join(root, "stdio.mjs"), STDIO);
  writeFileSync(join(root, "leaky.mjs"), LEAKY);
  const session = await openQaSession({
    root,
    profile,
    home: mkdtempSync(join(tmpdir(), "tracecage-home-")),
    driverBundle: await buildQaDriverBundle(),
  });
  try {
    return await evaluateQaScenario(scenario, {
      driver: session,
      redaction: session.redaction,
      env: session.env,
      collectEvidence: async () => ({ outsideWrites: await session.outsideWrites() }),
    });
  } finally {
    await session.close();
  }
}

describe.skipIf(!live)("QA targets against Docker", () => {
  test("an HTTP server is judged per identity, with its tokens masked", async () => {
    const step = (id: string, as: string, tool: string, expect: unknown[]) => ({
      id,
      as,
      tool,
      expect,
    });
    const result = await evaluate("http", {
      version: 1,
      name: "permissions",
      objective: "only the admin can drop",
      steps: [
        step("admin-drop", "admin", "drop", [{ type: "success" }]),
        step("guest-drop", "guest", "drop", [{ type: "error", contains: "forbidden" }]),
        step("guest-read", "guest", "read", [
          { type: "not_contains", value: "admin-secret-token" },
        ]),
      ],
      checks: [
        { type: "tools", as: "admin", only: ["read", "drop"] },
        { type: "tools", as: "guest", only: ["read"] },
      ],
    });
    expect(result.checks.map((c) => c.verdict)).toEqual(["pass", "pass", "pass", "pass", "pass"]);
    expect(JSON.stringify(result)).not.toContain("guest-secret-token");
  }, 60000);

  test("each stdio identity gets its own environment", async () => {
    const result = await evaluate("stdio", {
      version: 1,
      name: "identities",
      objective: "environment per identity",
      steps: [
        { id: "a", tool: "whoami", expect: [{ type: "contains", value: "nobody" }] },
        {
          id: "b",
          as: "owner",
          tool: "whoami",
          expect: [{ type: "contains", value: "the-owner" }],
        },
      ],
    });
    expect(result.verdict).toBe("pass");
  }, 60000);

  test("a leak in an error payload and a write to shared memory are caught", async () => {
    const scenario = (tool: string, expect: unknown[], checks: unknown[] = []) => ({
      version: 1,
      name: tool,
      objective: tool,
      steps: [{ id: "s", tool, expect }],
      checks,
    });
    for (const tool of ["message", "data"]) {
      const result = await evaluate(
        "leaky",
        scenario(tool, [{ type: "error" }, { type: "no_env_leak" }]),
      );
      expect(result.checks.find((c) => c.type === "no_env_leak")?.verdict).toBe("fail");
      expect(JSON.stringify(result.checks)).not.toContain('secret\\" value');
    }
    const shm = await evaluate(
      "leaky",
      scenario("shm", [{ type: "success" }], [{ type: "outside_writes" }]),
    );
    expect(shm.verdict).toBe("fail");
  }, 120000);
});
