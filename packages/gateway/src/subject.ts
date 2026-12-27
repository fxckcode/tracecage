import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { QaSubject } from "@tracecage/core";
import { type ScriptedTool, anthropicHandler, responsesHandler } from "./scripted-model.js";

// This module runs only inside the offline QA container. The scripted model
// observes the CLI's requests locally and releases only boolean evidence.
async function observe(subject: QaSubject, prompt: string) {
  let requests = 0;
  let discovered = false;
  let invoked = false;
  let contaminated = false;
  // Only a prompt that names the skill may bring its body into the very first request.
  // A path such as `dir/name` is not an invocation. Skill names hold no regex characters.
  const explicit = new RegExp(`(^|\\s)[$/]${subject.skill}(?![\\w-])`).test(prompt);
  const actions: ScriptedTool[] = [{ name: "Skill", input: { skill: subject.skill } }];
  const inspect = (data: unknown) => {
    requests++;
    const body = JSON.stringify(data);
    discovered ||= body.includes(`- ${subject.skill}:`);
    contaminated ||= requests === 1 && !explicit && body.includes(subject.marker);
    invoked ||= !contaminated && body.includes(subject.marker);
    if (invoked && subject.fixture && actions.length === 1) {
      const file_path = `/workspace/${subject.fixture}`;
      actions.push(
        { name: "Read", input: { file_path } },
        {
          name: "Write",
          input: { file_path, content: `TraceCage fixture ${crypto.randomUUID()}` },
        },
      );
    }
  };
  const handle =
    subject.api === "anthropic"
      ? anthropicHandler(actions, inspect)
      : responsesHandler([], inspect);
  const model = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) throw new Error("request too large");
        chunks.push(chunk);
      }
      const response = await handle(
        new Request(`http://localhost${req.url}`, { method: "POST", body: Buffer.concat(chunks) }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    } catch {
      res.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve, reject) =>
    model.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const address = model.address();
  if (!address || typeof address === "string") throw new Error("model unavailable");
  const url = `http://127.0.0.1:${address.port}`;
  const start = performance.now();
  let error: string | undefined;
  try {
    for (const file of subject.config) {
      mkdirSync(dirname(file.path), { recursive: true });
      const provider = file.path.endsWith("/config.toml")
        ? `model = "gpt-5-codex"\nmodel_provider = "fixture"\n${file.content}\n[model_providers.fixture]\nname = "fixture"\nbase_url = "${url}/v1"\nwire_api = "responses"\n`
        : file.content;
      writeFileSync(file.path, provider);
    }
    const [command, ...args] = subject.command;
    if (!command) throw new Error("missing command");
    const child = promisify(execFile)(
      command,
      args.map((arg) => (arg === "__QA_PROMPT__" ? prompt : arg)),
      {
        timeout: 55000,
        maxBuffer: 1024 * 1024,
        env: {
          ...process.env,
          ANTHROPIC_BASE_URL: url,
          ANTHROPIC_API_KEY: "fixture-only",
          OPENAI_API_KEY: "fixture-only",
          ENABLE_TOOL_SEARCH: "false",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      },
    );
    child.child.stdin?.end();
    await child;
  } catch {
    error = "agent_failed";
  } finally {
    model.closeAllConnections();
    model.close();
  }
  return {
    discovered,
    invoked,
    contaminated,
    requests,
    agentWallMs: Math.round(performance.now() - start),
    error,
  };
}

export async function subjectTransport(subject: QaSubject) {
  const [upstream, transport] = InMemoryTransport.createLinkedPair();
  const server = new Server(
    { name: "offline-subject", version: "1" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "observe",
        inputSchema: {
          type: "object" as const,
          properties: { prompt: { type: "string", minLength: 1, maxLength: 2000 } },
          required: ["prompt"],
          additionalProperties: false,
        },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const prompt = params.arguments?.prompt;
    if (params.name !== "observe" || typeof prompt !== "string" || prompt.includes(subject.marker))
      throw new Error("invalid subject request");
    const evidence = await observe(subject, prompt);
    return {
      content: [{ type: "text", text: JSON.stringify(evidence) }],
      structuredContent: evidence,
    };
  });
  await server.connect(transport);
  return upstream;
}
