import type { ProviderFailureReason } from "@pilot/agent-runtime";

export class ProviderFault extends Error {
  constructor(
    readonly category: ProviderFailureReason,
    readonly transient = false,
    readonly afterMs?: number,
  ) {
    super(category);
  }
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProviderFault("protocol_error");
  }
  return value as Record<string, unknown>;
}

export function json(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    throw new ProviderFault("protocol_error");
  }
}

export function remoteFault(
  code: unknown,
  status?: number,
  retryAfter?: string | null,
): ProviderFault {
  if (status === 401 || status === 403 || code === "invalid_api_key") {
    return new ProviderFault("authentication");
  }
  if (status === 429 || code === "rate_limit_exceeded") {
    let ms: number | undefined;
    if (retryAfter) {
      const seconds = Number(retryAfter);
      const delay = Number.isFinite(seconds)
        ? seconds * 1000
        : Date.parse(retryAfter) - Date.now();
      if (Number.isSafeInteger(delay)) {
        ms = Math.max(0, delay);
      }
    }
    return new ProviderFault("rate_limit", true, ms);
  }
  if (code === "context_length_exceeded") {
    return new ProviderFault("context_limit");
  }
  if (status === 404 || code === "model_not_found") {
    return new ProviderFault("unsupported_model");
  }
  if (status === 408 || (status && status >= 500) || code === "server_error") {
    return new ProviderFault("transport", true);
  }
  return new ProviderFault("protocol_error");
}

export async function* lines(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let afterCarriageReturn = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      let chunk: string;
      try {
        chunk = decoder.decode(value, { stream: !done });
      } catch {
        throw new ProviderFault("protocol_error");
      }
      if (chunk) {
        const start = afterCarriageReturn && chunk.startsWith("\n") ? 1 : 0;
        afterCarriageReturn = chunk.endsWith("\r");
        const parts = chunk.slice(start).split(/\r\n|[\r\n]/);
        const tail = parts.pop() ?? "";
        for (const part of parts) {
          yield pending + part;
          pending = "";
        }
        pending += tail;
      }
      if (done) {
        if (pending) {
          yield pending;
        }
        return;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

export function tokenUsage(
  input: unknown,
  output: unknown,
): { usage?: { inputTokens?: number; outputTokens?: number } } {
  function count(value: unknown): number | undefined {
    if (value === undefined) {
      return undefined;
    }
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      throw new ProviderFault("protocol_error");
    }
    return value;
  }
  const inputTokens = count(input);
  const outputTokens = count(output);
  if (inputTokens === undefined && outputTokens === undefined) {
    return {};
  }
  return {
    usage: {
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
    },
  };
}
