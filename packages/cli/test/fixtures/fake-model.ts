import {
  type ScriptedTool,
  anthropicHandler,
  responsesHandler,
  toolSpec,
} from "@tracecage/gateway";
export type { ScriptedTool } from "@tracecage/gateway";
function serve(handle: (request: Request) => Promise<Response>) {
  const server = Bun.serve({ port: 0, hostname: "0.0.0.0", idleTimeout: 60, fetch: handle });
  return { url: `http://host.docker.internal:${server.port}`, stop: () => server.stop(true) };
}

export function anthropicModel(...args: Parameters<typeof anthropicHandler>) {
  return serve(anthropicHandler(...args));
}
export function responsesModel(...args: Parameters<typeof responsesHandler>) {
  return serve(responsesHandler(...args));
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
