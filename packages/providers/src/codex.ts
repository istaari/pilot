import { endpointUrl, httpProvider } from "./http";
import {
  tokenUsage,
  json,
  lines,
  ProviderFault,
  record,
  remoteFault,
} from "./protocol";

import type { ProviderPost } from "./http";
import type {
  Message,
  Provider,
  ProviderRoundEvent,
  ToolCall,
} from "@pilot/agent-runtime";

const OFFICIAL_ENDPOINT = "https://api.openai.com/v1/responses";

function inputItems(
  message: Message,
  model: string,
  endpoint: string,
): unknown[] {
  if (message.role === "tool") {
    return [
      {
        type: "function_call_output",
        call_id: message.callId,
        output: message.text,
      },
    ];
  }
  if (message.role !== "assistant") {
    return [{ role: message.role, content: message.text }];
  }
  const items: unknown[] = [];
  const calls = message.toolCalls ?? [];
  const reasoning = new Map<number, unknown[]>();
  if (message.providerData && typeof message.providerData === "object") {
    const replay = record(message.providerData);
    if (
      replay.provider === "codex" &&
      replay.model === model &&
      replay.endpoint === endpoint &&
      Array.isArray(replay.reasoning)
    ) {
      for (const item of replay.reasoning) {
        const entry = record(item);
        const index = entry.afterCalls;
        if (
          typeof index !== "number" ||
          !Number.isSafeInteger(index) ||
          index < 0 ||
          index > calls.length
        ) {
          throw new ProviderFault("protocol_error");
        }
        const group = reasoning.get(index) ?? [];
        group.push(reasoningItem(entry.item));
        reasoning.set(index, group);
      }
    }
  }
  items.push(...(reasoning.get(0) ?? []));
  if (message.text) {
    items.push({ role: "assistant", content: message.text });
  }
  for (const [index, call] of calls.entries()) {
    items.push({
      type: "function_call",
      call_id: call.id,
      name: call.name,
      arguments: JSON.stringify(call.arguments),
    });
    items.push(...(reasoning.get(index + 1) ?? []));
  }
  return items;
}

function reasoningItem(raw: unknown): {
  type: "reasoning";
  id?: string;
  encrypted_content: string;
  summary: { type: "summary_text"; text: string }[];
} {
  const item = record(raw);
  if (item.type !== "reasoning" || typeof item.encrypted_content !== "string") {
    throw new ProviderFault("protocol_error");
  }
  return {
    type: "reasoning",
    ...(typeof item.id === "string" ? { id: item.id } : {}),
    encrypted_content: item.encrypted_content,
    summary: Array.isArray(item.summary)
      ? item.summary.map((summaryPart: unknown) => {
          const part = record(summaryPart);
          if (part.type !== "summary_text" || typeof part.text !== "string") {
            throw new ProviderFault("protocol_error");
          }
          return { type: "summary_text", text: part.text };
        })
      : [],
  };
}

function responseUsage(
  response: Record<string, unknown>,
): ReturnType<typeof tokenUsage> {
  if (response.usage === null || response.usage === undefined) {
    return {};
  }
  const usage = record(response.usage);
  return tokenUsage(usage.input_tokens, usage.output_tokens);
}

function toolCall(raw: unknown): ToolCall {
  const item = record(raw);
  if (
    typeof item.call_id !== "string" ||
    !item.call_id.trim() ||
    typeof item.name !== "string" ||
    !item.name.trim() ||
    typeof item.arguments !== "string"
  ) {
    throw new ProviderFault("protocol_error");
  }
  return {
    id: item.call_id,
    name: item.name,
    arguments: record(json(item.arguments)),
  };
}

async function* sse(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Record<string, unknown>> {
  let data: string[] = [];
  for await (const line of lines(body)) {
    if (line === "") {
      if (data.length) {
        const payload = data.join("\n");
        data = [];
        if (payload === "[DONE]") {
          return;
        }
        yield record(json(payload));
      }
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""));
    } else if (line === "data") {
      data.push("");
    }
  }
}

type PendingItems = Map<number, Record<string, unknown>>;

function completeRound(
  raw: unknown,
  pending: PendingItems,
  model: string,
  endpoint: string,
): ProviderRoundEvent {
  const response = record(raw);
  if (
    (response.status !== undefined && response.status !== "completed") ||
    (response.output !== undefined && !Array.isArray(response.output))
  ) {
    throw new ProviderFault("protocol_error");
  }
  const items: unknown[] =
    response.output ??
    [...pending.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
  const calls: ToolCall[] = [];
  const reasoning = [];
  for (const outputItem of items) {
    const item = record(outputItem);
    if (item.type === "function_call") {
      calls.push(toolCall(item));
    } else if (
      item.type === "reasoning" &&
      item.encrypted_content !== null &&
      item.encrypted_content !== undefined
    ) {
      reasoning.push({
        afterCalls: calls.length,
        item: reasoningItem(item),
      });
    }
  }
  return {
    type: "round_end",
    status: "completed",
    ...responseUsage(response),
    ...(calls.length ? { toolCalls: calls } : {}),
    ...(reasoning.length
      ? {
          providerData: { provider: "codex", endpoint, model, reasoning },
        }
      : {}),
  };
}

function updateArguments(
  event: Record<string, unknown>,
  pending: PendingItems,
): void {
  const item =
    typeof event.output_index === "number"
      ? pending.get(event.output_index)
      : undefined;
  if (item?.type !== "function_call") {
    throw new ProviderFault("protocol_error");
  }
  if (
    event.type === "response.function_call_arguments.delta" &&
    typeof event.delta === "string" &&
    typeof item.arguments === "string"
  ) {
    item.arguments += event.delta;
  } else if (
    event.type === "response.function_call_arguments.done" &&
    typeof event.arguments === "string"
  ) {
    item.arguments = event.arguments;
  } else {
    throw new ProviderFault("protocol_error");
  }
}

function trackItem(
  event: Record<string, unknown>,
  pending: PendingItems,
): void {
  const item = record(event.item);
  if (item.type === "function_call" || item.type === "reasoning") {
    if (
      typeof event.output_index !== "number" ||
      !Number.isSafeInteger(event.output_index) ||
      event.output_index < 0
    ) {
      throw new ProviderFault("protocol_error");
    }
    pending.set(event.output_index, item);
  }
}

async function* parse(
  body: ReadableStream<Uint8Array>,
  model: string,
  endpoint: string,
): AsyncGenerator<ProviderRoundEvent> {
  const pending = new Map<number, Record<string, unknown>>();
  for await (const event of sse(body)) {
    if (typeof event.type !== "string") {
      throw new ProviderFault("protocol_error");
    }
    switch (event.type) {
      case "response.output_text.delta":
      case "response.refusal.delta": {
        if (typeof event.delta !== "string") {
          throw new ProviderFault("protocol_error");
        }
        if (event.delta) {
          yield { type: "text_delta", text: event.delta };
        }
        break;
      }
      case "response.output_item.added":
      case "response.output_item.done": {
        trackItem(event, pending);
        break;
      }
      case "response.function_call_arguments.delta":
      case "response.function_call_arguments.done": {
        updateArguments(event, pending);
        break;
      }
      case "response.completed": {
        yield completeRound(event.response, pending, model, endpoint);
        return;
      }
      case "response.incomplete": {
        const response = record(event.response);
        const reason =
          response.incomplete_details === null ||
          response.incomplete_details === undefined
            ? undefined
            : record(response.incomplete_details).reason;
        yield {
          type: "round_end",
          status: "incomplete",
          ...responseUsage(response),
          ...(reason === "max_output_tokens" || reason === "content_filter"
            ? { stopReason: reason }
            : {}),
        };
        return;
      }
      case "response.failed":
        throw remoteFault(record(record(event.response).error).code);
      case "error":
        throw remoteFault(event.code);
    }
  }
}

/** Create a Responses adapter. Read the selected key from the environment for each round. */
export function createCodexProvider(
  options: {
    endpoint?: string;
    api_key_env?: string;
    env?: Readonly<Record<string, string | undefined>>;
    post?: ProviderPost;
  } = {},
): Provider {
  const endpoint = endpointUrl(options.endpoint ?? OFFICIAL_ENDPOINT, false);
  const official = endpoint.href === OFFICIAL_ENDPOINT;
  const variable = official ? "OPENAI_API_KEY" : options.api_key_env;
  if (
    !variable ||
    !/^[A-Za-z_][A-Za-z_0-9]*$/.test(variable) ||
    (!official && variable.toUpperCase() === "OPENAI_API_KEY") ||
    (official && options.api_key_env && options.api_key_env !== variable)
  ) {
    throw new Error("Invalid Codex key variable for this endpoint.");
  }
  return httpProvider(
    endpoint,
    options.post,
    () => {
      const env = options.env ?? process.env;
      const key = Object.hasOwn(env, variable) ? env[variable] : undefined;
      if (typeof key !== "string" || !/^[!-~]+$/.test(key)) {
        throw new ProviderFault("authentication");
      }
      return { authorization: "Bearer " + key };
    },
    (round) => ({
      model: round.model,
      stream: true,
      store: false,
      max_output_tokens: round.maxOutputTokens,
      include: ["reasoning.encrypted_content"],
      input: round.messages.flatMap((m) =>
        inputItems(m, round.model, endpoint.href),
      ),
      ...(round.tools
        ? {
            tools: round.tools.map((t) => ({
              type: "function",
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
              strict: false,
            })),
          }
        : {}),
    }),
    (body, round) => parse(body, round.model, endpoint.href),
  );
}
