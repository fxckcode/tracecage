/** Scripted model API: asks for each tool once, then finishes. */

function sse(events: [string, unknown][]): Response {
  const body = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  return new Response(body.join(""), { headers: { "content-type": "text/event-stream" } });
}

function serve(handle: (request: Request) => Promise<Response>) {
  const server = Bun.serve({ port: 0, hostname: "0.0.0.0", idleTimeout: 60, fetch: handle });
  return { url: `http://host.docker.internal:${server.port}`, stop: () => server.stop(true) };
}

export type ScriptedTool = string | { name: string; input?: unknown };

function toolSpec(tool: ScriptedTool | undefined) {
  return typeof tool === "string" || tool === undefined
    ? { name: tool, input: { text: "hello" } }
    : { name: tool.name, input: tool.input ?? { text: "hello" } };
}

export function anthropicModel(tools: ScriptedTool[], observe?: (body: unknown) => void) {
  return serve(async (request) => {
    if (!new URL(request.url).pathname.endsWith("/v1/messages")) return Response.json({});
    const body = (await request.json()) as {
      tools?: { name: string }[];
      messages: { content: unknown }[];
    };
    observe?.(body);
    const done = JSON.stringify(body.messages).split('"type":"tool_result"').length - 1;
    const offered = new Set((body.tools ?? []).map((t) => t.name));
    const next = toolSpec(tools[done]);
    const use = next.name !== undefined && offered.has(next.name);
    const block = use
      ? { type: "tool_use", id: `toolu_${done}`, name: next.name, input: {} }
      : { type: "text", text: "" };
    const delta = use
      ? { type: "input_json_delta", partial_json: JSON.stringify(next.input) }
      : { type: "text_delta", text: "done" };
    return sse([
      [
        "message_start",
        {
          type: "message_start",
          message: {
            id: `msg_${done}`,
            type: "message",
            role: "assistant",
            model: "test",
            content: [],
            stop_reason: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        },
      ],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: block }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "message_delta",
        {
          type: "message_delta",
          delta: { stop_reason: use ? "tool_use" : "end_turn" },
          usage: { output_tokens: 1 },
        },
      ],
      ["message_stop", { type: "message_stop" }],
    ]);
  });
}

/** OpenAI Responses API, as used by Codex. */
export function responsesModel(
  tools: { namespace: string; name: string }[],
  observe?: (body: unknown) => void,
) {
  return serve(async (request) => {
    if (!new URL(request.url).pathname.endsWith("/responses")) return Response.json({});
    const body = (await request.json()) as { input: { type?: string }[]; tools?: unknown };
    observe?.(body);
    const done = body.input.filter((item) => item.type === "function_call_output").length;
    const next = tools[done];
    const item = next
      ? {
          type: "function_call",
          call_id: `call_${done}`,
          ...next,
          arguments: JSON.stringify({ text: "hello" }),
        }
      : { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] };
    const id = `resp_${done}`;
    const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
    return sse([
      ["response.created", { type: "response.created", response: { id } }],
      ["response.output_item.done", { type: "response.output_item.done", item }],
      ["response.completed", { type: "response.completed", response: { id, usage } }],
    ]);
  });
}

/** OpenAI Chat Completions API, as used by OpenCode's compatible provider. */
export function chatModel(tools: ScriptedTool[], observe?: (body: unknown) => void) {
  return serve(async (request) => {
    if (!new URL(request.url).pathname.endsWith("/chat/completions")) return Response.json({});
    const body = (await request.json()) as {
      messages: { role: string }[];
      tools?: { function: { name: string } }[];
    };
    observe?.(body);
    const done = body.messages.filter((m) => m.role === "tool").length;
    const offered = new Set((body.tools ?? []).map((t) => t.function.name));
    const next = toolSpec(tools[done]);
    const delta =
      next.name !== undefined && offered.has(next.name)
        ? {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call_${done}`,
                type: "function",
                function: { name: next.name, arguments: JSON.stringify(next.input) },
              },
            ],
          }
        : { role: "assistant", content: "done" };
    const chunk = (choice: object) =>
      `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "test", choices: [{ index: 0, ...choice }] })}\n\n`;
    const finish = "tool_calls" in delta ? "tool_calls" : "stop";
    return new Response(
      `${chunk({ delta, finish_reason: null })}${chunk({ delta: {}, finish_reason: finish })}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  });
}
