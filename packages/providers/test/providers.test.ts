import { expect, test } from "bun:test";

import { runTurn, ToolRegistry } from "@pilot/agent-runtime";

import { createCodexProvider, createOllamaProvider } from "@pilot/providers";

import type {
  Provider,
  ProviderRoundEvent,
  ProviderRoundRequest,
} from "@pilot/agent-runtime";
import type { ProviderPost } from "@pilot/providers";

const ROUND: ProviderRoundRequest = {
  model: "fixture",
  messages: [{ role: "user", text: "Do the check" }],
  maxOutputTokens: 100,
  signal: new AbortController().signal,
};
const ENV = { OPENAI_API_KEY: "official-fixture", LOCAL_KEY: "custom-fixture" };

async function events(provider: Provider): Promise<ProviderRoundEvent[]> {
  const result: ProviderRoundEvent[] = [];
  for await (const event of provider.streamRound(ROUND)) {
    result.push(event);
  }
  return result;
}

function stream(lines: unknown[], codex: boolean): Response {
  const body = lines
    .map((line) =>
      codex
        ? "data: " + JSON.stringify(line) + "\r\n\r\n"
        : JSON.stringify(line) + "\n",
    )
    .join("");
  const bytes = new TextEncoder().encode(body);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 3) {
          controller.enqueue(bytes.slice(i, i + 3));
        }
        controller.close();
      },
    }),
  );
}

const CALL = {
  type: "function_call",
  id: "fc_fixture",
  call_id: "original-call",
  name: "check",
  arguments: "{}",
};
const REASONING = {
  type: "reasoning",
  id: "rs_fixture",
  summary: [],
  encrypted_content: "fixture-ciphertext",
};
test.each(["ollama", "codex"] as const)(
  "%s streams text and sends a tool result on the next round",
  async (kind) => {
    const codex = kind === "codex";
    const requests: unknown[] = [];
    const destinations: string[] = [];
    const keys: (string | undefined)[] = [];
    const post: ProviderPost = async (url, init) => {
      destinations.push(url.href);
      keys.push(init.headers.authorization);
      requests.push(JSON.parse(init.body) as unknown);
      const first = requests.length === 1;
      const lines = codex
        ? first
          ? [
              { type: "response.output_text.delta", delta: "hé" },
              {
                type: "response.output_item.added",
                output_index: 1,
                item: { ...CALL, arguments: "" },
              },
              {
                type: "response.function_call_arguments.delta",
                output_index: 1,
                delta: "{",
              },
              {
                type: "response.function_call_arguments.delta",
                output_index: 1,
                delta: "}",
              },
              {
                type: "response.completed",
                response: { output: [REASONING, CALL] },
              },
            ]
          : [{ type: "response.completed", response: { output: [] } }]
        : first
          ? [
              { message: { role: "assistant", content: "hé" }, done: false },
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [{ function: { name: "check", arguments: {} } }],
                },
                done: false,
              },
              { message: { role: "assistant", content: "" }, done: true },
            ]
          : [{ message: { role: "assistant", content: "" }, done: true }];
      return Promise.resolve(stream(lines, codex));
    };
    const provider = codex
      ? createCodexProvider({ env: ENV, post })
      : createOllamaProvider({ post });
    const tools = new ToolRegistry(
      [
        {
          name: "check",
          description: "Check.",
          inputSchema: { type: "object" },
          effects: ["read"],
          handler: () => "result",
        },
      ],
      { authorize: () => "allow", record: () => undefined },
    );
    const seen = [];
    for await (const event of runTurn(
      provider,
      {
        ...ROUND,
        contextBudget: {
          contextLimit: 200,
          outputLimit: 100,
          estimateInputTokens: () => 1,
          estimateOutputTokens: () => 1,
        },
        limits: {
          timeoutMs: 2000,
          maxRetries: 0,
          maxRounds: 2,
          maxToolCalls: 1,
          maxToolOutputBytes: 100,
        },
      },
      tools,
    )) {
      seen.push(event);
    }
    expect(seen).toEqual([
      { type: "text_delta", text: "hé" },
      { type: "turn_end", status: "completed", text: "hé" },
    ]);
    expect(destinations[0]).toBe(
      codex
        ? "https://api.openai.com/v1/responses"
        : "http://127.0.0.1:11434/api/chat",
    );
    expect(keys[0]).toBe(codex ? "Bearer official-fixture" : undefined);
    if (codex) {
      expect(requests[1]).toMatchObject({
        store: false,
        model: "fixture",
        max_output_tokens: 99,
        input: expect.arrayContaining([
          REASONING,
          expect.objectContaining({
            type: "function_call",
            call_id: "original-call",
          }),
          {
            type: "function_call_output",
            call_id: "original-call",
            output: "result",
          },
        ]) as unknown,
      });
    } else {
      expect(requests[1]).toMatchObject({
        stream: true,
        options: { num_predict: 99 },
        messages: expect.arrayContaining([
          { role: "tool", tool_name: "check", content: "result" },
        ]) as unknown,
      });
    }
  },
);
test("custom endpoint requires its own key and rejects a redirect to another origin", async () => {
  const sent: string[] = [];
  const provider = createCodexProvider({
    endpoint: "https://fixture.invalid/responses",
    api_key_env: "LOCAL_KEY",
    env: ENV,
    post: async (url, init) => {
      sent.push(url.origin + " " + String(init.headers.authorization));
      return Promise.resolve(
        new Response(null, {
          status: 307,
          headers: { location: "https://other.invalid/r" },
        }),
      );
    },
  });
  expect(await events(provider)).toMatchObject([
    { type: "round_end", status: "failed", reason: "protocol_error" },
  ]);
  expect(sent).toEqual(["https://fixture.invalid Bearer custom-fixture"]);
  for (const name of [undefined, "OPENAI_API_KEY"]) {
    expect(() =>
      createCodexProvider({
        endpoint: "https://fixture.invalid/r",
        ...(name ? { api_key_env: name } : {}),
        env: ENV,
      }),
    ).toThrow();
  }
});
test("rejects unsafe destinations before sending data", () => {
  expect(() =>
    createOllamaProvider({ endpoint: "https://remote.invalid" }),
  ).toThrow();
  for (const endpoint of [
    "http://example.invalid/r",
    "https://user:pass@example.invalid/r",
  ]) {
    expect(() =>
      createCodexProvider({ endpoint, api_key_env: "LOCAL_KEY", env: ENV }),
    ).toThrow();
  }
});
test.each(["ollama", "codex"] as const)(
  "%s normalizes failures",
  async (kind) => {
    const codex = kind === "codex";
    for (const [response, reason, status] of [
      [
        new Response("private fixture", {
          status: 429,
          headers: { "retry-after": "2" },
        }),
        "rate_limit",
        "failed",
      ],
      [
        new Response(codex ? "data: bad\n\n" : "bad\n"),
        "protocol_error",
        "failed",
      ],
      [new Response(""), "transport", "incomplete"],
    ] as const) {
      const post: ProviderPost = () => Promise.resolve(response);
      const result = await events(
        codex
          ? createCodexProvider({ env: ENV, post })
          : createOllamaProvider({ post }),
      );
      expect(result).toEqual([
        {
          type: "round_end",
          status,
          reason,
          ...(reason === "rate_limit" ? { retry: { afterMs: 2000 } } : {}),
        },
      ]);
    }
  },
);

test("both default transports send a round to a local HTTP fixture", async () => {
  const paths: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      paths.push(new URL(request.url).pathname);
      if (
        request.method !== "POST" ||
        !(await request.text()).includes('"model":"fixture"')
      ) {
        return new Response(null, { status: 400 });
      }
      if (request.headers.get("authorization") === "Bearer custom-fixture") {
        return stream(
          [{ type: "response.completed", response: { output: [] } }],
          true,
        );
      }
      return stream([{ done: true, message: { content: "ok" } }], false);
    },
  });
  try {
    const base = server.url.origin;
    expect(await events(createOllamaProvider({ endpoint: base }))).toEqual([
      { type: "text_delta", text: "ok" },
      { type: "round_end", status: "completed" },
    ]);
    expect(
      await events(
        createCodexProvider({
          endpoint: base + "/responses",
          api_key_env: "LOCAL_KEY",
          env: ENV,
        }),
      ),
    ).toEqual([{ type: "round_end", status: "completed" }]);
    expect(paths).toEqual(["/api/chat", "/responses"]);
  } finally {
    await server.stop(true);
  }
});

test("Codex assembles interleaved argument fragments by output index", async () => {
  const rows: unknown[] = [];
  for (const index of [0, 1]) {
    rows.push({
      type: "response.output_item.added",
      output_index: index,
      item: { ...CALL, call_id: "call-" + String(index), arguments: "" },
    });
  }
  for (const delta of ['{"value":', "1}"]) {
    for (const index of [1, 0]) {
      rows.push({
        type: "response.function_call_arguments.delta",
        output_index: index,
        delta,
      });
    }
  }
  rows.push({ type: "response.completed", response: {} });
  const provider = createCodexProvider({
    env: ENV,
    post: () => Promise.resolve(stream(rows, true)),
  });
  expect(await events(provider)).toEqual([
    {
      type: "round_end",
      status: "completed",
      toolCalls: [0, 1].map((index) => ({
        id: "call-" + String(index),
        name: "check",
        arguments: { value: 1 },
      })),
    },
  ]);
});
test("a missing key produces a safe authentication error before network access", async () => {
  let sent = false;
  const provider = createCodexProvider({
    env: {},
    post: () => {
      sent = true;
      return Promise.resolve(new Response());
    },
  });
  expect(await events(provider)).toEqual([
    { type: "round_end", status: "failed", reason: "authentication" },
  ]);
  expect(sent).toBe(false);
});

test.each(["ollama", "codex"] as const)(
  "%s reports token usage and the length stop",
  async (kind) => {
    const codex = kind === "codex";
    const rows = codex
      ? [
          {
            type: "response.incomplete",
            response: {
              incomplete_details: { reason: "max_output_tokens" },
              usage: { input_tokens: 12, output_tokens: 4 },
            },
          },
        ]
      : [
          {
            done: true,
            message: { content: "" },
            done_reason: "length",
            prompt_eval_count: 12,
            eval_count: 4,
          },
        ];
    const post: ProviderPost = () => Promise.resolve(stream(rows, codex));
    const provider = codex
      ? createCodexProvider({ env: ENV, post })
      : createOllamaProvider({ post });
    expect(await events(provider)).toEqual([
      {
        type: "round_end",
        status: "incomplete",
        stopReason: codex ? "max_output_tokens" : "length",
        usage: { inputTokens: 12, outputTokens: 4 },
      },
    ]);
  },
);

test("a contradictory Codex terminal event cannot authorize a tool batch", async () => {
  const post: ProviderPost = () =>
    Promise.resolve(
      stream(
        [
          {
            type: "response.completed",
            response: { status: "incomplete", output: [CALL] },
          },
        ],
        true,
      ),
    );
  expect(await events(createCodexProvider({ env: ENV, post }))).toEqual([
    { type: "round_end", status: "failed", reason: "protocol_error" },
  ]);
});
test("Ollama maps a context error from HTTP without exposing its text", async () => {
  const post: ProviderPost = () =>
    Promise.resolve(
      Response.json(
        { error: "fixture exceeds context length" },
        { status: 400 },
      ),
    );
  expect(await events(createOllamaProvider({ post }))).toEqual([
    { type: "round_end", status: "failed", reason: "context_limit" },
  ]);
});

test("custom endpoints reject every spelling of the official key variable", () => {
  expect(() =>
    createCodexProvider({
      endpoint: "https://fixture.invalid/responses",
      api_key_env: "openai_api_key",
      env: ENV,
    }),
  ).toThrow();
});
test.each(["ollama", "codex"] as const)(
  "%s preserves visible text when the connection breaks",
  async (kind) => {
    const codex = kind === "codex";
    const prefix = codex
      ? 'data: {"type":"response.output_text.delta","delta":"partial"}\n\n'
      : '{"done":false,"message":{"content":"partial"}}\n';
    let first = true;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (first) {
          first = false;
          controller.enqueue(new TextEncoder().encode(prefix));
        } else {
          controller.error(new Error("private fixture"));
        }
      },
    });
    const post: ProviderPost = () => Promise.resolve(new Response(body));
    const provider = codex
      ? createCodexProvider({ post, env: ENV })
      : createOllamaProvider({ post });
    expect(await events(provider)).toEqual([
      { type: "text_delta", text: "partial" },
      { type: "round_end", status: "incomplete", reason: "transport" },
    ]);
  },
);

test("Codex reads an event stream with carriage-return line endings", async () => {
  const post: ProviderPost = () =>
    Promise.resolve(
      new Response(
        ': connected\r\rdata: {"type":"response.completed","response":{"output":[]}}\r\r',
      ),
    );
  expect(await events(createCodexProvider({ post, env: ENV }))).toEqual([
    { type: "round_end", status: "completed" },
  ]);
});

test("Codex replays encrypted reasoning beside its original tool call", async () => {
  const second = { ...CALL, call_id: "second" };
  const nextReason = {
    ...REASONING,
    id: "rs_two",
    summary: [{ type: "summary_text", text: "fixture summary" }],
  };
  const inputs: unknown[] = [];
  const provider = createCodexProvider({
    env: ENV,
    post: (_url, init) => {
      inputs.push(JSON.parse(init.body) as unknown);
      return Promise.resolve(
        stream(
          [
            {
              type: "response.completed",
              response: { output: [REASONING, CALL, nextReason, second] },
            },
          ],
          true,
        ),
      );
    },
  });
  const [first] = await events(provider);
  if (first?.type !== "round_end" || !first.toolCalls) {
    throw new Error("Missing fixture tool calls.");
  }
  for await (const event of provider.streamRound({
    ...ROUND,
    messages: [
      {
        role: "assistant",
        text: "",
        toolCalls: first.toolCalls,
        providerData: first.providerData,
      },
    ],
  })) {
    if (event.type === "round_end") {
      break;
    }
  }
  expect(inputs[1]).toMatchObject({
    input: [
      REASONING,
      { type: "function_call", call_id: CALL.call_id },
      nextReason,
      { type: "function_call", call_id: second.call_id },
    ],
  });
});
