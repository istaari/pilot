import { expect, test } from "bun:test";

import { runTurn, ToolRegistry } from "@pilot/agent-runtime";

import type {
  Message,
  Provider,
  ProviderRoundEvent,
  ProviderRoundRequest,
  ToolAuthorization,
  ToolDefinition,
  ToolRegistration,
  ToolRecord,
  ToolResultMessage,
  TurnEvent,
  TurnRequest,
} from "@pilot/agent-runtime";

const TURN_LIMITS = {
  timeoutMs: 2_000,
  maxRounds: 4,
  maxToolCalls: 8,
  maxToolOutputBytes: 1_024,
  maxRetries: 1,
};

const TURN_REQUEST: TurnRequest = {
  model: "fake-model",
  messages: [{ role: "user", text: "Say hello." }],
  contextBudget: {
    contextLimit: 16,
    outputLimit: 4,
    estimateInputTokens: (round) => round.messages.length,
    estimateOutputTokens: (text) => Math.ceil(text.length / 16),
  },
  limits: TURN_LIMITS,
};

async function collectTurn(
  provider: Provider,
  tools?: ToolRegistry,
  turnRequest: TurnRequest = TURN_REQUEST,
): Promise<TurnEvent[]> {
  const events: TurnEvent[] = [];
  for await (const event of runTurn(provider, turnRequest, tools)) {
    events.push(event);
  }
  return events;
}

test("streams text before the provider completes the round", async () => {
  let providerContinued = false;
  let receivedRequest: ProviderRoundRequest | undefined;
  const provider: Provider = {
    async *streamRound(input) {
      receivedRequest = input;
      yield Promise.resolve<ProviderRoundEvent>({
        type: "text_delta",
        text: "Hello",
      });
      providerContinued = true;
      yield { type: "text_delta", text: "!" };
      yield { type: "round_end", status: "completed" };
    },
  };

  const turn = runTurn(provider, TURN_REQUEST)[Symbol.asyncIterator]();
  expect(await turn.next()).toEqual({
    done: false,
    value: { type: "text_delta", text: "Hello" },
  });
  expect(receivedRequest).toMatchObject({
    model: "fake-model",
    messages: [{ role: "user", text: "Say hello." }],
    maxOutputTokens: 4,
  });
  expect(providerContinued).toBe(false);

  expect((await turn.next()).value).toEqual({ type: "text_delta", text: "!" });
  expect((await turn.next()).value).toEqual({
    type: "turn_end",
    status: "completed",
    text: "Hello!",
  });
  expect((await turn.next()).done).toBe(true);
});

test("aborts the provider before cleanup when the host closes the turn", async () => {
  let abortedAtCleanup: boolean | undefined;
  const provider: Provider = {
    async *streamRound(input) {
      try {
        yield Promise.resolve<ProviderRoundEvent>({
          type: "text_delta",
          text: "Hello",
        });
        yield { type: "round_end", status: "completed" };
      } finally {
        abortedAtCleanup = input.signal.aborted;
      }
    },
  };

  for await (const event of runTurn(provider, TURN_REQUEST)) {
    expect(event).toEqual({ type: "text_delta", text: "Hello" });
    break;
  }
  expect(abortedAtCleanup).toBe(true);
});

test("withholds text when the host cancels during output estimation", async () => {
  const controller = new AbortController();
  const events = await collectTurn(
    {
      async *streamRound() {
        yield Promise.resolve<ProviderRoundEvent>({
          type: "text_delta",
          text: "Hello",
        });
        yield { type: "round_end", status: "completed" };
      },
    },
    undefined,
    {
      ...TURN_REQUEST,
      signal: controller.signal,
      contextBudget: {
        ...TURN_REQUEST.contextBudget,
        estimateOutputTokens() {
          controller.abort();
          return 1;
        },
      },
    },
  );

  expect(events).toEqual([{ type: "turn_end", status: "cancelled", text: "" }]);
});

test.each(["incomplete", "failed"] as const)(
  "forwards an explicit %s status",
  async (status) => {
    const events = await collectTurn({
      async *streamRound() {
        yield Promise.resolve<ProviderRoundEvent>({
          type: "round_end",
          status,
        });
      },
    });

    expect(events).toEqual([{ type: "turn_end", status, text: "" }]);
  },
);

test("reports partial text when the provider closes without a final status", async () => {
  const events = await collectTurn({
    async *streamRound() {
      yield Promise.resolve<ProviderRoundEvent>({
        type: "text_delta",
        text: "Hello",
      });
    },
  });

  expect(events).toEqual([
    { type: "text_delta", text: "Hello" },
    {
      type: "turn_end",
      status: "incomplete",
      reason: "missing_terminal_event",
      text: "Hello",
    },
  ]);
});

test("reports a provider exception without exposing its raw message", async () => {
  const events = await collectTurn({
    async *streamRound() {
      yield Promise.resolve<ProviderRoundEvent>({
        type: "text_delta",
        text: "Hello",
      });
      throw new Error("Private fixture details");
    },
  });

  expect(events).toEqual([
    { type: "text_delta", text: "Hello" },
    {
      type: "turn_end",
      status: "failed",
      reason: "provider_exception",
      text: "Hello",
    },
  ]);
});

const ECHO_DEFINITION = {
  name: "echo",
  description: "Return a label.",
  inputSchema: {
    type: "object",
    properties: { label: { type: "string" } },
    required: ["label"],
    additionalProperties: false,
  },
} satisfies ToolDefinition;

function registerTools(
  registrations: readonly Omit<ToolRegistration, "effects">[],
): ToolRegistry {
  return new ToolRegistry(
    registrations.map((tool) => ({ ...tool, effects: ["read"] })),
    { authorize: () => "allow", record: () => undefined },
  );
}

const FIRST_CALL = {
  id: "call-1",
  name: "echo",
  arguments: { label: "first" },
};
const SECOND_CALL = {
  id: "call-2",
  name: "echo",
  arguments: { label: "second" },
};

test("runs tool calls in response order and returns results with their call IDs", async () => {
  const execution: string[] = [];
  const tools = registerTools([
    {
      ...ECHO_DEFINITION,
      async handler({ label }) {
        execution.push(`start ${String(label)}`);
        await Promise.resolve();
        execution.push(`finish ${String(label)}`);
        return String(label);
      },
    },
  ]);
  const rounds: ProviderRoundRequest[] = [];

  const events = await collectTurn(
    {
      async *streamRound(input) {
        rounds.push(input);
        if (rounds.length === 1) {
          yield { type: "text_delta", text: "Checking. " };
          yield Promise.resolve<ProviderRoundEvent>({
            type: "round_end",
            status: "completed",
            toolCalls: [FIRST_CALL, SECOND_CALL],
          });
          return;
        }
        yield { type: "text_delta", text: "Done." };
        yield { type: "round_end", status: "completed" };
      },
    },
    tools,
  );

  expect(execution).toEqual([
    "start first",
    "finish first",
    "start second",
    "finish second",
  ]);
  expect(rounds[0]?.tools).toEqual([ECHO_DEFINITION]);
  expect(rounds[0]?.messages).toEqual(TURN_REQUEST.messages);
  expect(rounds[1]?.messages.slice(1)).toEqual([
    {
      role: "assistant",
      text: "Checking. ",
      toolCalls: [FIRST_CALL, SECOND_CALL],
    },
    {
      role: "tool",
      callId: "call-1",
      name: "echo",
      text: "first",
      isError: false,
    },
    {
      role: "tool",
      callId: "call-2",
      name: "echo",
      text: "second",
      isError: false,
    },
  ]);
  expect(rounds).toHaveLength(2);
  expect(events.at(-1)).toEqual({
    type: "turn_end",
    status: "completed",
    text: "Checking. Done.",
  });
});

test("returns correlated errors for invalid arguments, unknown tools, and handler exceptions", async () => {
  const execution: unknown[] = [];
  const tools = registerTools([
    {
      ...ECHO_DEFINITION,
      handler({ label }) {
        execution.push(label);
        throw new Error("Private fixture details");
      },
    },
  ]);
  let followUp: ProviderRoundRequest | undefined;
  const events = await collectTurn(
    {
      async *streamRound(input) {
        if (input.messages.length === 1) {
          yield Promise.resolve<ProviderRoundEvent>({
            type: "round_end",
            status: "completed",
            toolCalls: [
              { ...FIRST_CALL, arguments: { label: 123 } },
              { ...SECOND_CALL, name: "missing" },
              { ...FIRST_CALL, id: "call-3" },
            ],
          });
          return;
        }
        followUp = input;
        yield { type: "round_end", status: "completed" };
      },
    },
    tools,
  );

  expect(execution).toEqual(["first"]);
  expect(followUp?.messages.slice(2)).toEqual([
    {
      role: "tool",
      callId: "call-1",
      name: "echo",
      text: "Invalid tool arguments.",
      isError: true,
    },
    {
      role: "tool",
      callId: "call-2",
      name: "missing",
      text: "Unknown tool.",
      isError: true,
    },
    {
      role: "tool",
      callId: "call-3",
      name: "echo",
      text: "Tool execution failed.",
      isError: true,
    },
  ]);
  expect(events.at(-1)?.type).toBe("turn_end");
});

test.each(["incomplete", "failed"] as const)(
  "ignores calls when the round ends with status %s",
  async (status) => {
    const execution: unknown[] = [];
    const tools = registerTools([
      {
        ...ECHO_DEFINITION,
        handler({ label }) {
          execution.push(label);
          return String(label);
        },
      },
    ]);

    const events = await collectTurn(
      {
        async *streamRound() {
          yield Promise.resolve<ProviderRoundEvent>({
            type: "round_end",
            status,
            toolCalls: [FIRST_CALL],
          });
        },
      },
      tools,
    );

    expect(execution).toEqual([]);
    expect(events).toEqual([{ type: "turn_end", status, text: "" }]);
  },
);

test("rejects duplicate call IDs before any handler runs", async () => {
  const execution: unknown[] = [];
  const tools = registerTools([
    {
      ...ECHO_DEFINITION,
      handler({ label }) {
        execution.push(label);
        return String(label);
      },
    },
  ]);

  const events = await collectTurn(
    {
      async *streamRound() {
        yield Promise.resolve<ProviderRoundEvent>({
          type: "round_end",
          status: "completed",
          toolCalls: [FIRST_CALL, { ...SECOND_CALL, id: FIRST_CALL.id }],
        });
      },
    },
    tools,
  );

  expect(execution).toEqual([]);
  expect(events).toEqual([
    {
      type: "turn_end",
      status: "failed",
      reason: "invalid_tool_call_ids",
      text: "",
    },
  ]);
});

test("rejects duplicate tool names and invalid schemas at registration", () => {
  const tool = { ...ECHO_DEFINITION, handler: () => "echo" };
  expect(() => registerTools([tool, tool])).toThrow();
  expect(() =>
    registerTools([
      { ...tool, inputSchema: { type: "object", required: "label" } },
    ]),
  ).toThrow();
  expect(() =>
    registerTools([
      { ...tool, inputSchema: { type: "object", nullable: true } },
    ]),
  ).toThrow();
});

test("keeps the registered schema intact when a consumer edits a nested definition", () => {
  const tools = registerTools([{ ...ECHO_DEFINITION, handler: () => "echo" }]);
  const required = tools.definitions[0]?.inputSchema.required;
  if (!Array.isArray(required)) {
    throw new Error("Expected required tool arguments.");
  }
  Reflect.set(required, 0, "other");

  expect(tools.definitions).toEqual([ECHO_DEFINITION]);
});

test.each([
  -1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.MAX_SAFE_INTEGER + 1,
])(
  "rejects invalid tool output-byte limit %s before any side effect",
  async (limit) => {
    const actions: string[] = [];
    const tools = new ToolRegistry(
      [
        {
          ...ECHO_DEFINITION,
          effects: ["read"],
          handler() {
            actions.push("handle");
            return "example";
          },
        },
      ],
      {
        authorize() {
          actions.push("authorize");
          return "allow";
        },
        record(event) {
          actions.push(event.type);
        },
      },
    );
    const result = await tools
      .execute(FIRST_CALL, new AbortController().signal, limit)
      .catch((error: unknown) => error);
    expect(result).toBeInstanceOf(RangeError);
    expect(actions).toEqual([]);
  },
);

test("returns a tool error when a JavaScript handler supplies a non-text result", async () => {
  const registration = { ...ECHO_DEFINITION, handler: () => "example" };
  Reflect.set(registration, "handler", () => 42);
  const tools = registerTools([registration]);
  const result = await tools.execute(
    FIRST_CALL,
    new AbortController().signal,
    128,
  );
  expect(result).toMatchObject({
    callId: FIRST_CALL.id,
    text: "Tool execution failed.",
    isError: true,
  });
});

test("applies the byte limit to tool errors before recording or returning them", async () => {
  const records: ToolRecord[] = [];
  const tools = new ToolRegistry([], {
    authorize: () => "deny",
    record(event) {
      records.push(event);
    },
  });
  const result = await tools.execute(
    FIRST_CALL,
    new AbortController().signal,
    4,
  );
  const expected = {
    role: "tool",
    callId: FIRST_CALL.id,
    name: FIRST_CALL.name,
    text: "Unkn",
    truncated: true,
    isError: true,
  } satisfies ToolResultMessage;
  expect(result).toEqual(expected);
  expect(records).toEqual([{ type: "tool_result", result: expected }]);
});

test("accepts a zero tool output-byte limit and records an empty prefix", async () => {
  const records: ToolRecord[] = [];
  const tools = new ToolRegistry(
    [{ ...ECHO_DEFINITION, effects: ["read"], handler: () => "example" }],
    {
      authorize: () => "allow",
      record(event) {
        records.push(event);
      },
    },
  );
  const result = await tools.execute(
    FIRST_CALL,
    new AbortController().signal,
    0,
  );
  const expected = {
    role: "tool",
    callId: FIRST_CALL.id,
    name: FIRST_CALL.name,
    text: "",
    truncated: true,
    isError: false,
  } satisfies ToolResultMessage;
  expect(result).toEqual(expected);
  expect(records.at(-1)).toEqual({ type: "tool_result", result: expected });
});

test.each([
  "allow",
  "deny",
  "policy_error",
  "start_error",
  "result_error",
] as const)(
  "honors the authorization and record order for %s",
  async (mode) => {
    const order: string[] = [];
    const records: ToolRecord[] = [];
    let authorization: ToolAuthorization | undefined;
    let result: ProviderRoundRequest | undefined;
    const tools = new ToolRegistry(
      [
        {
          ...ECHO_DEFINITION,
          effects: ["write"],
          handler({ label }) {
            order.push("handle");
            return String(label);
          },
        },
      ],
      {
        authorize(input) {
          order.push("authorize");
          authorization = input;
          if (mode === "policy_error") {
            throw new Error("Private policy details");
          }
          return mode === "deny" ? "deny" : "allow";
        },
        async record(record) {
          await Promise.resolve();
          order.push(record.type);
          if (
            (mode === "start_error" && record.type === "tool_start") ||
            (mode === "result_error" && record.type === "tool_result")
          ) {
            throw new Error("Private record details");
          }
          records.push(record);
        },
      },
    );

    const events = await collectTurn(
      {
        async *streamRound(input) {
          if (input.messages.length === 1) {
            yield Promise.resolve<ProviderRoundEvent>({
              type: "round_end",
              status: "completed",
              toolCalls:
                mode === "start_error" || mode === "result_error"
                  ? [FIRST_CALL, SECOND_CALL]
                  : [FIRST_CALL],
            });
            return;
          }
          order.push("follow_up");
          result = input;
          yield { type: "round_end", status: "completed" };
        },
      },
      tools,
    );

    expect(authorization).toEqual({
      id: "call-1",
      name: "echo",
      arguments: { label: "first" },
      effects: ["write"],
    });
    const expectedOrder = {
      allow: ["authorize", "tool_start", "handle", "tool_result", "follow_up"],
      deny: ["authorize", "tool_result", "follow_up"],
      policy_error: ["authorize", "tool_result", "follow_up"],
      start_error: ["authorize", "tool_start"],
      result_error: ["authorize", "tool_start", "handle", "tool_result"],
    };
    expect(order).toEqual(expectedOrder[mode]);
    if (mode === "allow" || mode === "result_error") {
      expect(records[0]).toEqual({
        type: "tool_start",
        callId: "call-1",
        name: "echo",
        effects: ["write"],
      });
    }

    if (mode === "start_error" || mode === "result_error") {
      expect(result).toBeUndefined();
      expect(events.at(-1)).toEqual({
        type: "turn_end",
        status: "failed",
        text: "",
        reason:
          mode === "start_error"
            ? "tool_start_record_failed"
            : "tool_result_record_failed",
      });
      expect(records).toHaveLength(mode === "start_error" ? 0 : 1);
      return;
    }

    const message: ToolResultMessage = {
      role: "tool",
      name: "echo",
      callId: "call-1",
      text: {
        allow: "first",
        deny: "Tool permission denied.",
        policy_error: "Tool permission check failed.",
      }[mode],
      isError: mode !== "allow",
    };
    expect(records.at(-1)).toEqual({ type: "tool_result", result: message });
    expect(result?.messages.at(-1)).toEqual(message);
  },
);

test("drops whole closed turns while preserving instructions and tool exchanges", async () => {
  const initialInstruction: Message = {
    role: "system",
    text: "Initial instruction",
  };
  const anotherInstruction: Message = {
    role: "system",
    text: "Another instruction",
  };
  const oldTurn: Message[] = [
    { role: "user", text: "Old input" },
    { role: "assistant", text: "Old reply" },
  ];
  const pastCall = { ...FIRST_CALL, id: "past-call" };
  const recentTurn: Message[] = [
    { role: "user", text: "Recent input" },
    { role: "assistant", text: "Recent reply", toolCalls: [pastCall] },
    {
      role: "tool",
      callId: "past-call",
      name: "echo",
      text: "first",
      isError: false,
    },
  ];
  const currentInput: Message = { role: "user", text: "Current input" };
  const history = [
    initialInstruction,
    ...oldTurn,
    anotherInstruction,
    ...recentTurn,
    currentInput,
  ];
  const tools = registerTools([{ ...ECHO_DEFINITION, handler: () => "first" }]);
  const rounds: ProviderRoundRequest[] = [];

  await collectTurn(
    {
      async *streamRound(input) {
        rounds.push(input);
        yield Promise.resolve<ProviderRoundEvent>(
          rounds.length === 1
            ? {
                type: "round_end",
                status: "completed",
                toolCalls: [FIRST_CALL],
              }
            : { type: "round_end", status: "completed" },
        );
      },
    },
    tools,
    {
      model: "fake-model",
      messages: history,
      limits: TURN_LIMITS,
      contextBudget: {
        ...TURN_REQUEST.contextBudget,
        contextLimit: 10,
        outputLimit: 3,
        estimateInputTokens: (round) =>
          round.messages.length + (round.tools?.length ?? 0),
      },
    },
  );

  expect(rounds.map((round) => round.maxOutputTokens)).toEqual([3, 3]);
  expect(rounds[0]?.messages).toEqual([
    initialInstruction,
    anotherInstruction,
    ...recentTurn,
    currentInput,
  ]);
  expect(rounds[1]?.messages).toEqual([
    initialInstruction,
    anotherInstruction,
    currentInput,
    { role: "assistant", text: "", toolCalls: [FIRST_CALL] },
    {
      role: "tool",
      callId: "call-1",
      name: "echo",
      text: "first",
      isError: false,
    },
  ]);
  expect(history).toEqual([
    initialInstruction,
    ...oldTurn,
    anotherInstruction,
    ...recentTurn,
    currentInput,
  ]);
});

test("stops when the active tool exchange exceeds the input budget", async () => {
  const rounds: ProviderRoundRequest[] = [];
  const tools = registerTools([{ ...ECHO_DEFINITION, handler: () => "first" }]);

  const events = await collectTurn(
    {
      async *streamRound(input) {
        rounds.push(input);
        yield { type: "text_delta", text: "Checking." };
        yield Promise.resolve<ProviderRoundEvent>(
          rounds.length === 1
            ? {
                type: "round_end",
                status: "completed",
                toolCalls: [FIRST_CALL],
              }
            : { type: "round_end", status: "completed" },
        );
      },
    },
    tools,
    {
      ...TURN_REQUEST,
      contextBudget: {
        ...TURN_REQUEST.contextBudget,
        contextLimit: 4,
        outputLimit: 2,
        estimateInputTokens: (round) =>
          round.messages.length + (round.tools?.length ?? 0),
      },
    },
  );

  expect(rounds).toHaveLength(1);
  expect(events).toEqual([
    { type: "text_delta", text: "Checking." },
    {
      type: "turn_end",
      status: "failed",
      text: "Checking.",
      reason: "context_limit",
    },
  ]);
});

test.each([
  {
    contextLimit: 2,
    outputLimit: 1,
    estimateInputTokens: () => 2,
    reason: "context_limit",
  },
  {
    contextLimit: 2,
    outputLimit: 2,
    estimateInputTokens: () => 0,
    reason: "invalid_context_budget",
  },
  {
    contextLimit: 2,
    outputLimit: 1,
    estimateInputTokens: () => Number.NaN,
    reason: "context_estimate_failed",
  },
  {
    contextLimit: 2,
    outputLimit: 1,
    estimateInputTokens: () => {
      throw new Error("Private estimator details");
    },
    reason: "context_estimate_failed",
  },
] as const)(
  "blocks a round when prompt sizing fails with %o",
  async ({ reason, ...contextBudget }) => {
    let started = false;
    const events = await collectTurn(
      {
        async *streamRound() {
          started = true;
          yield Promise.resolve<ProviderRoundEvent>({
            type: "round_end",
            status: "completed",
          });
        },
      },
      undefined,
      {
        ...TURN_REQUEST,
        contextBudget: { ...TURN_REQUEST.contextBudget, ...contextBudget },
      },
    );

    expect(started).toBe(false);
    expect(events).toEqual([
      { type: "turn_end", status: "failed", text: "", reason },
    ]);
  },
);

test.each(["transient", "visible", "permanent"] as const)(
  "retries provider failures only when eligible (%s)",
  async (mode) => {
    const attempts: { model: string; time: number }[] = [];
    const events = await collectTurn(
      {
        async *streamRound(input) {
          attempts.push({ model: input.model, time: performance.now() });
          if (mode === "visible") {
            yield { type: "text_delta", text: "Partial" };
          }
          yield Promise.resolve<ProviderRoundEvent>(
            mode === "transient" && attempts.length === 2
              ? { type: "round_end", status: "completed" }
              : {
                  type: "round_end",
                  status: "failed",
                  ...(mode !== "permanent" ? { retry: { afterMs: 25 } } : {}),
                },
          );
        },
      },
      undefined,
      { ...TURN_REQUEST, limits: TURN_LIMITS },
    );

    if (mode === "transient") {
      expect(attempts.map(({ model }) => model)).toEqual([
        "fake-model",
        "fake-model",
      ]);
      expect(
        (attempts[1]?.time ?? 0) - (attempts[0]?.time ?? 0),
      ).toBeGreaterThanOrEqual(20);
      expect(events.at(-1)).toEqual({
        type: "turn_end",
        status: "completed",
        text: "",
      });
      return;
    }
    expect(attempts).toHaveLength(1);
    expect(events.at(-1)).toEqual({
      type: "turn_end",
      status: "failed",
      text: mode === "visible" ? "Partial" : "",
    });
  },
);

test("retries the fitted request and keeps the selected model for the turn", async () => {
  const attempts: ProviderRoundRequest[] = [];
  let estimates = 0;
  const selection = {
    ...TURN_REQUEST,
    model: "original",
    contextBudget: {
      ...TURN_REQUEST.contextBudget,
      estimateInputTokens(input: ProviderRoundRequest) {
        estimates += 1;
        return input.messages.length;
      },
    },
  };
  const tools = registerTools([{ ...ECHO_DEFINITION, handler: () => "first" }]);
  const events = await collectTurn(
    {
      async *streamRound(input) {
        attempts.push(input);
        if (attempts.length === 1) {
          selection.model = "next-turn-model";
          yield Promise.resolve<ProviderRoundEvent>({
            type: "round_end",
            status: "failed",
            retry: {},
          });
        } else if (attempts.length === 2) {
          yield {
            type: "round_end",
            status: "completed",
            toolCalls: [FIRST_CALL],
          };
        } else {
          yield { type: "round_end", status: "completed" };
        }
      },
    },
    tools,
    selection,
  );

  expect(attempts.map((attempt) => attempt.model)).toEqual([
    "original",
    "original",
    "original",
  ]);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(estimates).toBe(2);
  expect(events).toEqual([{ type: "turn_end", status: "completed", text: "" }]);
});

test.each(["retry_limit", "timeout"] as const)(
  "stops a transient failure at the %s limit",
  async (reason) => {
    let attempts = 0;
    const events = await collectTurn(
      {
        async *streamRound() {
          attempts += 1;
          yield Promise.resolve<ProviderRoundEvent>({
            type: "round_end",
            status: "failed",
            retry: reason === "timeout" ? { afterMs: 2_000 } : {},
          });
        },
      },
      undefined,
      {
        ...TURN_REQUEST,
        limits: {
          ...TURN_LIMITS,
          timeoutMs: reason === "timeout" ? 30 : 2_000,
        },
      },
    );

    expect(attempts).toBe(reason === "timeout" ? 1 : 2);
    expect(events.at(-1)).toEqual(
      reason === "timeout"
        ? { type: "turn_end", status: "incomplete", text: "", reason }
        : { type: "turn_end", status: "failed", text: "", reason },
    );
  },
);

test("does not retry after accepting a round with tool calls", async () => {
  let rounds = 0;
  let toolRuns = 0;
  const tools = registerTools([
    {
      ...ECHO_DEFINITION,
      handler: () => {
        toolRuns += 1;
        return "first";
      },
    },
  ]);
  const events = await collectTurn(
    {
      async *streamRound() {
        rounds += 1;
        yield Promise.resolve<ProviderRoundEvent>(
          rounds === 1
            ? {
                type: "round_end",
                status: "completed",
                toolCalls: [FIRST_CALL],
              }
            : { type: "round_end", status: "failed", retry: {} },
        );
      },
    },
    tools,
    { ...TURN_REQUEST, limits: TURN_LIMITS },
  );

  expect(rounds).toBe(2);
  expect(toolRuns).toBe(1);
  expect(events.at(-1)).toEqual({
    type: "turn_end",
    status: "failed",
    text: "",
  });
});

test("cancels a provider that is waiting for data", async () => {
  const controller = new AbortController();
  let providerSignal: AbortSignal | undefined;
  const provider: Provider = {
    async *streamRound(input) {
      providerSignal = input.signal;
      controller.abort();
      await Bun.sleep(60);
      yield { type: "round_end", status: "completed" };
    },
  };

  const events = await collectTurn(provider, undefined, {
    ...TURN_REQUEST,
    signal: controller.signal,
    limits: TURN_LIMITS,
  });
  expect(providerSignal?.aborted).toBe(true);
  expect(events).toEqual([{ type: "turn_end", status: "cancelled", text: "" }]);
});

test("cancellation signals the active handler and stops the next call", async () => {
  const controller = new AbortController();
  const handled: unknown[] = [];
  const records: ToolRecord[] = [];
  let signalled = false;
  const tools = new ToolRegistry(
    [
      {
        ...ECHO_DEFINITION,
        effects: ["write"],
        async handler({ label }, signal) {
          handled.push(label);
          controller.abort();
          await Promise.resolve();
          signalled = signal.aborted;
          return String(label);
        },
      },
    ],
    {
      authorize: () => "allow",
      record: (record) => {
        records.push(record);
      },
    },
  );
  let rounds = 0;

  const events = await collectTurn(
    {
      async *streamRound() {
        rounds += 1;
        yield Promise.resolve<ProviderRoundEvent>(
          rounds === 1
            ? {
                type: "round_end",
                status: "completed",
                toolCalls: [FIRST_CALL, SECOND_CALL],
              }
            : { type: "round_end", status: "completed" },
        );
      },
    },
    tools,
    { ...TURN_REQUEST, signal: controller.signal, limits: TURN_LIMITS },
  );

  expect(signalled).toBe(true);
  expect(handled).toEqual(["first"]);
  expect(records.map((record) => record.type)).toEqual([
    "tool_start",
    "tool_result",
  ]);
  expect(rounds).toBe(1);
  expect(events.at(-1)).toEqual({
    type: "turn_end",
    status: "cancelled",
    text: "",
  });
});

test("cancellation while recording a start prevents handler dispatch", async () => {
  const controller = new AbortController();
  const records: ToolRecord[] = [];
  let ran = false;
  const tools = new ToolRegistry(
    [
      {
        ...ECHO_DEFINITION,
        effects: ["write"],
        handler() {
          ran = true;
          return "first";
        },
      },
    ],
    {
      authorize: () => "allow",
      record(record) {
        records.push(record);
        if (record.type === "tool_start") {
          controller.abort();
        }
      },
    },
  );
  const events = await collectTurn(
    {
      async *streamRound() {
        yield Promise.resolve<ProviderRoundEvent>({
          type: "round_end",
          status: "completed",
          toolCalls: [FIRST_CALL],
        });
      },
    },
    tools,
    { ...TURN_REQUEST, signal: controller.signal },
  );

  expect(ran).toBe(false);
  expect(records.at(-1)).toEqual({
    type: "tool_result",
    result: {
      role: "tool",
      callId: "call-1",
      name: "echo",
      text: "Tool execution cancelled before it started.",
      isError: true,
    },
  });
  expect(events.at(-1)).toEqual({
    type: "turn_end",
    status: "cancelled",
    text: "",
  });
});

test.each(["round_limit", "tool_call_limit"] as const)(
  "stops before a tool batch that exceeds the %s limit",
  async (reason) => {
    const executed: unknown[] = [];
    const tools = registerTools([
      {
        ...ECHO_DEFINITION,
        handler({ label }) {
          executed.push(label);
          return String(label);
        },
      },
    ]);
    let rounds = 0;
    const events = await collectTurn(
      {
        async *streamRound() {
          rounds += 1;
          yield Promise.resolve<ProviderRoundEvent>(
            rounds === 1
              ? {
                  type: "round_end",
                  status: "completed",
                  toolCalls: [FIRST_CALL, SECOND_CALL],
                }
              : { type: "round_end", status: "completed" },
          );
        },
      },
      tools,
      {
        ...TURN_REQUEST,
        limits: {
          ...TURN_LIMITS,
          ...(reason === "round_limit"
            ? { maxRounds: 1 }
            : { maxToolCalls: 1 }),
        },
      },
    );

    expect(executed).toEqual([]);
    expect(rounds).toBe(1);
    expect(events.at(-1)).toEqual({
      type: "turn_end",
      status: "incomplete",
      text: "",
      reason,
    });
  },
);

test("shares the output token allowance across provider rounds", async () => {
  const allowances: number[] = [];
  const tools = registerTools([{ ...ECHO_DEFINITION, handler: () => "first" }]);
  const events = await collectTurn(
    {
      async *streamRound(input) {
        allowances.push(input.maxOutputTokens);
        if (allowances.length === 1) {
          yield { type: "text_delta", text: "abc" };
          yield Promise.resolve<ProviderRoundEvent>({
            type: "round_end",
            status: "completed",
            toolCalls: [FIRST_CALL],
          });
          return;
        }
        yield { type: "text_delta", text: "!" };
        yield { type: "text_delta", text: "extra" };
        yield { type: "round_end", status: "completed" };
      },
    },
    tools,
    {
      ...TURN_REQUEST,
      limits: TURN_LIMITS,
      contextBudget: {
        ...TURN_REQUEST.contextBudget,
        estimateOutputTokens: (text) => text.length,
      },
    },
  );

  expect(allowances).toEqual([4, 1]);
  expect(events).toEqual([
    { type: "text_delta", text: "abc" },
    { type: "text_delta", text: "!" },
    {
      type: "turn_end",
      status: "incomplete",
      reason: "output_limit",
      text: "abc!",
    },
  ]);
});

test("records and sends a truncated tool result without splitting a UTF-8 character", async () => {
  const records: ToolRecord[] = [];
  const tools = new ToolRegistry(
    [{ ...ECHO_DEFINITION, effects: ["read"], handler: () => "é💡z" }],
    {
      authorize: () => "allow",
      record: (record) => {
        records.push(record);
      },
    },
  );
  let sent: Message | undefined;
  await collectTurn(
    {
      async *streamRound(input) {
        if (input.messages.length === 1) {
          yield Promise.resolve<ProviderRoundEvent>({
            type: "round_end",
            status: "completed",
            toolCalls: [FIRST_CALL],
          });
          return;
        }
        sent = input.messages.at(-1);
        yield { type: "round_end", status: "completed" };
      },
    },
    tools,
    { ...TURN_REQUEST, limits: { ...TURN_LIMITS, maxToolOutputBytes: 4 } },
  );

  const expected = {
    role: "tool",
    name: "echo",
    callId: "call-1",
    text: "é",
    isError: false,
    truncated: true,
  } as const;
  expect(records.at(-1)).toEqual({ type: "tool_result", result: expected });
  expect(sent).toEqual(expected);
});
