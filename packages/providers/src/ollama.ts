import { endpointUrl, httpProvider } from "./http";
import { tokenUsage, json, lines, ProviderFault, record } from "./protocol";

import type { ProviderPost } from "./http";
import type {
  Message,
  Provider,
  ProviderRoundEvent,
  ToolCall,
} from "@pilot/agent-runtime";

function message(input: Message): {
  role: Message["role"];
  content: string;
  tool_name?: string;
  tool_calls?: { function: { name: string; arguments: unknown } }[];
} {
  if (input.role === "tool") {
    return { role: "tool", content: input.text, tool_name: input.name };
  }
  if (input.role === "assistant" && input.toolCalls) {
    return {
      role: input.role,
      content: input.text,
      tool_calls: input.toolCalls.map((call) => ({
        function: { name: call.name, arguments: call.arguments },
      })),
    };
  }
  return { role: input.role, content: input.text };
}

function parseToolCall(raw: unknown): ToolCall {
  const call = record(raw);
  const fn = record(call.function);
  if (
    typeof fn.name !== "string" ||
    !fn.name.trim() ||
    (call.id !== undefined && (typeof call.id !== "string" || !call.id.trim()))
  ) {
    throw new ProviderFault("protocol_error");
  }
  return {
    id: call.id ?? crypto.randomUUID(),
    name: fn.name,
    arguments: record(fn.arguments),
  };
}

async function* parse(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<ProviderRoundEvent> {
  const calls: ToolCall[] = [];
  for await (const line of lines(body)) {
    if (!line.trim()) {
      continue;
    }
    const chunk = record(json(line));
    if (typeof chunk.error === "string") {
      if (/model .*not found/i.test(chunk.error)) {
        throw new ProviderFault("unsupported_model");
      }
      if (/context length|context window/i.test(chunk.error)) {
        throw new ProviderFault("context_limit");
      }
      throw new ProviderFault("protocol_error");
    }
    const msg = record(chunk.message);
    if (typeof chunk.done !== "boolean" || typeof msg.content !== "string") {
      throw new ProviderFault("protocol_error");
    }
    if (msg.content) {
      yield { type: "text_delta", text: msg.content };
    }
    if (msg.tool_calls !== undefined) {
      if (!Array.isArray(msg.tool_calls)) {
        throw new ProviderFault("protocol_error");
      }
      for (const raw of msg.tool_calls) {
        calls.push(parseToolCall(raw));
      }
    }
    if (chunk.done) {
      const metadata = {
        ...tokenUsage(chunk.prompt_eval_count, chunk.eval_count),
        ...(typeof chunk.done_reason === "string" &&
        ["stop", "length", "load", "unload"].includes(chunk.done_reason)
          ? { stopReason: chunk.done_reason }
          : {}),
      };
      if (chunk.done_reason === "length") {
        yield { type: "round_end", status: "incomplete", ...metadata };
      } else {
        yield {
          type: "round_end",
          status: "completed",
          ...metadata,
          ...(calls.length ? { toolCalls: calls } : {}),
        };
      }
      return;
    }
  }
}

/** Connect to the native chat API on a loopback server. */
export function createOllamaProvider(
  options: { endpoint?: string; post?: ProviderPost } = {},
): Provider {
  const server = endpointUrl(
    options.endpoint ?? "http://127.0.0.1:11434",
    true,
  );
  return httpProvider(
    new URL("/api/chat", server),
    options.post,
    () => ({}),
    (round) => ({
      model: round.model,
      stream: true,
      messages: round.messages.map(message),
      options: { num_predict: round.maxOutputTokens },
      ...(round.tools
        ? {
            tools: round.tools.map((t) => ({
              type: "function",
              function: {
                name: t.name,
                description: t.description,
                parameters: t.inputSchema,
              },
            })),
          }
        : {}),
    }),
    parse,
  );
}
