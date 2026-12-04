import { ToolRegistry } from "./tools";
import {
  interruptibleEvents,
  isNonnegativeSafeInteger,
  startTurnControl,
  validTurnLimits,
  waitBeforeRetry,
} from "./turn-control";

import type { ToolCall, ToolDefinition, ToolResultMessage } from "./tools";
import type { TurnControl, TurnLimits } from "./turn-control";

export { ToolRegistry } from "./tools";
export type { TurnLimits } from "./turn-control";
export type {
  ToolAuthorization,
  ToolCall,
  ToolControls,
  ToolDefinition,
  ToolEffect,
  ToolRecord,
  ToolRegistration,
  ToolResultMessage,
} from "./tools";

export type Message =
  | { readonly role: "system" | "user"; readonly text: string }
  | {
      readonly role: "assistant";
      readonly text: string;
      readonly toolCalls?: readonly ToolCall[];
      readonly providerData?: unknown;
    }
  | ToolResultMessage;

export interface TurnRequest {
  readonly model: string;
  readonly messages: readonly Message[];
  readonly contextBudget: ContextBudget;
  readonly limits: TurnLimits;
  readonly signal?: AbortSignal;
}

export interface ContextBudget {
  readonly contextLimit: number;
  readonly outputLimit: number;
  estimateInputTokens(request: ProviderRoundRequest): number;
  estimateOutputTokens(text: string): number;
}

export interface ProviderRoundRequest {
  readonly model: string;
  readonly messages: readonly Message[];
  readonly tools?: readonly ToolDefinition[];
  readonly maxOutputTokens: number;
  readonly signal: AbortSignal;
}

export type RoundStatus = "completed" | "incomplete" | "failed";

export type TextDelta = {
  readonly type: "text_delta";
  readonly text: string;
};

export type ProviderFailureReason =
  | "authentication"
  | "rate_limit"
  | "transport"
  | "context_limit"
  | "unsupported_model"
  | "protocol_error";

type RoundEnd = {
  readonly type: "round_end";
  readonly status: RoundStatus;
  readonly toolCalls?: readonly ToolCall[];
  readonly reason?: ProviderFailureReason;
  readonly stopReason?: string;
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  };
  readonly providerData?: unknown;
  readonly retry?: { readonly afterMs?: number };
};

export type ProviderRoundEvent = TextDelta | RoundEnd;

export interface Provider {
  streamRound(request: ProviderRoundRequest): AsyncIterable<ProviderRoundEvent>;
}

type ContextFailureReason =
  "invalid_context_budget" | "context_estimate_failed" | "context_limit";

type TurnOutcome =
  | { readonly status: RoundStatus | "cancelled"; readonly reason?: never }
  | {
      readonly status: "incomplete";
      readonly reason:
        | ProviderFailureReason
        | "missing_terminal_event"
        | "timeout"
        | "round_limit"
        | "tool_call_limit"
        | "output_limit";
    }
  | {
      readonly status: "failed";
      readonly reason:
        | ProviderFailureReason
        | "provider_exception"
        | ContextFailureReason
        | "invalid_turn_limits"
        | "retry_limit"
        | "output_estimate_failed"
        | "invalid_tool_call_ids"
        | "tool_start_record_failed"
        | "tool_result_record_failed";
    };

export type TurnEvent =
  | TextDelta
  | (TurnOutcome & { readonly type: "turn_end"; readonly text: string });

const EMPTY_TOOLS = new ToolRegistry([], {
  authorize: () => "deny",
  record: () => undefined,
});

function fitRoundContext(
  request: ProviderRoundRequest,
  budget: ContextBudget,
): ProviderRoundRequest | { readonly reason: ContextFailureReason } {
  const { contextLimit, outputLimit } = budget;
  if (
    !Number.isSafeInteger(contextLimit) ||
    !Number.isSafeInteger(outputLimit) ||
    outputLimit <= 0 ||
    outputLimit >= contextLimit
  ) {
    return { reason: "invalid_context_budget" };
  }

  const inputLimit = contextLimit - request.maxOutputTokens;
  const fits = (candidate: ProviderRoundRequest): boolean => {
    const estimate = budget.estimateInputTokens(candidate);
    if (!isNonnegativeSafeInteger(estimate)) {
      throw new RangeError("Expected a nonnegative integer token estimate.");
    }
    return estimate <= inputLimit;
  };

  try {
    if (fits(request)) {
      return request;
    }

    let seenUser = false;
    const pinnedMessages: Message[] = [];
    for (const [index, message] of request.messages.entries()) {
      if (message.role !== "user") {
        if (!seenUser || message.role === "system") {
          pinnedMessages.push(message);
        }
        continue;
      }
      if (seenUser) {
        const candidate = {
          ...request,
          messages: [...pinnedMessages, ...request.messages.slice(index)],
        };
        if (fits(candidate)) {
          return candidate;
        }
      }
      seenUser = true;
    }
  } catch {
    // Estimator errors can contain details from the request.
    return { reason: "context_estimate_failed" };
  }

  return { reason: "context_limit" };
}

function estimateOutputTokens(
  text: string,
  budget: ContextBudget,
): number | undefined {
  try {
    const estimate = budget.estimateOutputTokens(text);
    return isNonnegativeSafeInteger(estimate) ? estimate : undefined;
  } catch {
    // Estimator errors can contain details from the response.
    return undefined;
  }
}

type RoundResult =
  | { readonly text: string; readonly outcome: TurnOutcome }
  | {
      readonly text: string;
      readonly outputTokens: number;
      readonly calls: readonly ToolCall[];
      readonly providerData?: unknown;
    };

function finishAttempt(
  end: RoundEnd | undefined,
  text: string,
  outputTokens: number,
  attempt: number,
  maxRetries?: number,
): RoundResult | { retryAfterMs: number } {
  if (!end) {
    return {
      text,
      outcome: { status: "incomplete", reason: "missing_terminal_event" },
    };
  }
  if (end.status === "completed" && end.toolCalls?.length) {
    return {
      text,
      outputTokens,
      calls: end.toolCalls,
      providerData: end.providerData,
    };
  }
  const delay = end.retry?.afterMs ?? 0;
  if (
    end.status !== "failed" ||
    !end.retry ||
    text !== "" ||
    maxRetries === undefined ||
    !isNonnegativeSafeInteger(delay)
  ) {
    return {
      text,
      outcome:
        end.status !== "completed" && end.reason
          ? { status: end.status, reason: end.reason }
          : { status: end.status },
    };
  }
  if (attempt >= maxRetries) {
    return { text, outcome: { status: "failed", reason: "retry_limit" } };
  }
  return { retryAfterMs: delay };
}

async function* readProviderRound(
  provider: Provider,
  request: ProviderRoundRequest,
  budget: ContextBudget,
  control: TurnControl,
  maxRetries?: number,
): AsyncGenerator<TextDelta, RoundResult, void> {
  let text = "";
  let outputTokens = 0;
  for (let attempt = 0; ; attempt += 1) {
    const stopped = control.interruption();
    if (stopped) {
      return { text, outcome: stopped };
    }

    let end: RoundEnd | undefined;
    try {
      for await (const event of interruptibleEvents(
        provider.streamRound(request),
        request.signal,
      )) {
        const stoppedDuringRead = control.interruption();
        if (stoppedDuringRead) {
          return { text, outcome: stoppedDuringRead };
        }
        if (event.type === "round_end") {
          end = event;
          break;
        }
        if (event.text === "") {
          continue;
        }

        const nextText = text + event.text;
        const estimate = estimateOutputTokens(nextText, budget);
        const stoppedBeforeOutput = control.interruption();
        if (stoppedBeforeOutput) {
          return { text, outcome: stoppedBeforeOutput };
        }
        if (estimate === undefined) {
          control.abort();
          return {
            text,
            outcome: { status: "failed", reason: "output_estimate_failed" },
          };
        }
        if (estimate > request.maxOutputTokens) {
          control.abort();
          return {
            text,
            outcome: { status: "incomplete", reason: "output_limit" },
          };
        }

        text = nextText;
        outputTokens = estimate;
        // An early return at this yield must signal the adapter before iterator cleanup.
        let resumed = false;
        try {
          yield event;
          resumed = true;
        } finally {
          // eslint-disable-next-line max-depth -- standard generator early-exit detection; depth is unavoidable
          if (!resumed) {
            control.abort();
          }
        }
      }
    } catch {
      // Provider exceptions can contain sensitive request or response details.
      return {
        text,
        outcome: control.interruption() ?? {
          status: "failed",
          reason: "provider_exception",
        },
      };
    }

    const stoppedAfterRead = control.interruption();
    if (stoppedAfterRead) {
      return { text, outcome: stoppedAfterRead };
    }
    const result = finishAttempt(end, text, outputTokens, attempt, maxRetries);
    if (!("retryAfterMs" in result)) {
      return result;
    }
    await waitBeforeRetry(result.retryAfterMs, request.signal);
  }
}

/** Read all events for the final status. Breaking after a text event signals the active provider. */
export async function* runTurn(
  provider: Provider,
  request: TurnRequest,
  tools: ToolRegistry = EMPTY_TOOLS,
): AsyncIterable<TurnEvent> {
  const { model, contextBudget, limits } = request;
  if (!validTurnLimits(limits)) {
    yield {
      type: "turn_end",
      text: "",
      status: "failed",
      reason: "invalid_turn_limits",
    };
    return;
  }

  const control = startTurnControl(limits.timeoutMs, request.signal);
  const usedCallIds = new Set<string>();
  let messages = request.messages;
  let text = "";
  let outcome: TurnOutcome;
  let outputRemaining = contextBudget.outputLimit;
  let roundsUsed = 0;

  try {
    rounds: for (;;) {
      const stopped = control.interruption();
      if (stopped) {
        outcome = stopped;
        break;
      }
      const definitions = tools.definitions;
      const roundRequest = fitRoundContext(
        {
          model,
          messages,
          signal: control.signal,
          maxOutputTokens: outputRemaining,
          ...(definitions.length > 0 ? { tools: definitions } : {}),
        },
        contextBudget,
      );
      if ("reason" in roundRequest) {
        outcome = { status: "failed", reason: roundRequest.reason };
        break;
      }
      const round = yield* readProviderRound(
        provider,
        roundRequest,
        contextBudget,
        control,
        roundsUsed === 0 ? limits.maxRetries : undefined,
      );
      text += round.text;
      if ("outcome" in round) {
        outcome = round.outcome;
        break;
      }

      const { calls } = round;
      roundsUsed += 1;
      outputRemaining -= round.outputTokens;
      if (outputRemaining === 0) {
        outcome = { status: "incomplete", reason: "output_limit" };
        break;
      }
      if (roundsUsed >= limits.maxRounds) {
        outcome = { status: "incomplete", reason: "round_limit" };
        break;
      }
      if (calls.length > limits.maxToolCalls - usedCallIds.size) {
        outcome = { status: "incomplete", reason: "tool_call_limit" };
        break;
      }

      const callIds = new Set(calls.map((call) => call.id));
      if (
        callIds.size !== calls.length ||
        calls.some((call) => call.id.trim() === "" || usedCallIds.has(call.id))
      ) {
        outcome = { status: "failed", reason: "invalid_tool_call_ids" };
        break;
      }

      const results: ToolResultMessage[] = [];
      for (const call of calls) {
        const stoppedBeforeTool = control.interruption();
        if (stoppedBeforeTool) {
          outcome = stoppedBeforeTool;
          break rounds;
        }
        usedCallIds.add(call.id);
        const result = await tools.execute(
          call,
          control.signal,
          limits.maxToolOutputBytes,
        );
        if ("reason" in result) {
          outcome = { status: "failed", reason: result.reason };
          break rounds;
        }
        results.push(result);
      }
      messages = [
        ...roundRequest.messages,
        {
          role: "assistant",
          text: round.text,
          toolCalls: calls,
          ...(round.providerData !== undefined
            ? { providerData: round.providerData }
            : {}),
        },
        ...results,
      ];
    }
  } finally {
    control.dispose();
  }

  yield { type: "turn_end", text, ...outcome };
}
