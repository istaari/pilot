# Agent runtime technical design

The agent runtime streams text, processes tool calls, and reports the final status of a turn. [Implementation plan](../plan/pilot-implementation.md#run-an-agent-turn)

- **Status** Accepted
- **Owner** Pilot maintainers
- **Date** 2026-12-04
- **Relates to** [Architecture](../architecture.md#provider-contract), [ADR 0003](../adr/0003-turn-stream.md), [ADR 0004](../adr/0004-tool-validation.md), [ADR 0005](../adr/0005-tool-record-order.md), [ADR 0006](../adr/0006-context-budget.md), and [ADR 0007](../adr/0007-turn-stop-rules.md)

## Context and responsibility

The host selects the provider and supplies the model ID, ordered messages, and an optional tool registry. The runtime reads provider rounds and sends each text segment to the host. A completed round with tool calls starts another round after the runtime obtains the tool results.

## Public contract

| Operation | Input | Result | Fails when |
| --- | --- | --- | --- |
| `ToolRegistry` | Host tool definitions, handlers, policy, and recorder | A registry with compiled JSON Schemas | A tool name is empty or occurs more than once, or a schema is invalid |
| `ToolRegistry.execute` | Tool call, abort signal, and byte limit | The recorded tool result or a record failure | An invalid byte limit raises a `RangeError` before the permission check |
| `Provider.streamRound` | Model ID, ordered messages, available tool definitions, maximum output tokens, and abort signal | An async stream of text events and a final round event that can contain complete tool calls or transient failure metadata | The provider reports an incomplete or failed round |
| `runTurn` | Provider, turn request with a context budget and turn limits, optional abort signal, and optional tool registry | An async stream of text events and one final turn event | A context error, provider failure, invalid call IDs, or failed tool record ends the turn. A limit gives an incomplete status. Host cancellation gives a cancelled status. |

The host must read the stream to get the final event. If the host stops reading after a text event and closes the stream, the runtime signals the provider before it closes the provider stream. The host can use the abort signal to cancel while it waits for an event.

## Data model

Each message has a role and text. The role is system, user, assistant, or tool. An assistant message can include tool calls in response order. Each call has an ID, a name, and arguments. Each tool result has the original call ID and name, result text, and an error flag. The final turn event contains the status and the text received in order. For incomplete or failed turns, this text is partial.

Tool registrations declare effects for the host policy. A start record contains the call ID, name, and effects. A result record contains the tool result. The host gives the recorder the session and turn context.

The context limit and output allowance must be positive whole numbers. The output allowance must be smaller than the context limit. The estimator receives the full round request and returns a nonnegative whole number of input tokens.

The host also supplies a text token estimator. The runtime counts text per round and subtracts text from completed rounds from the turn output allowance. It sends the remaining allowance to the provider. The runtime stops before it emits a text segment that exceeds this allowance.

Use a nonnegative safe integer for the tool result limit in bytes. The limit applies to result text for both success and failure. If the text exceeds the limit, the registry records and returns a complete UTF-8 prefix and sets the truncation flag. A limit of zero permits empty text only.

The provider adapters report input and output token counts when the server supplies them. [Provider technical design](providers.md)

## Interactions

1. The host asks for a turn with a model ID and a user message.
2. The runtime fits the round request to the input budget before it calls the provider. The provider sends text segments. The runtime sends each segment to the host as it arrives.
3. The provider ends the round with a complete tool call. The runtime validates the arguments and asks the host policy about the call.
4. If the policy allows the call, the runtime saves the start record and runs the handler. If the policy denies the call or fails, the runtime creates an error result.
5. The runtime saves each result. It checks the input budget again before it sends the results to the provider.
6. A completed round without calls ends the turn. The runtime sends the status and all text to the host.

The runtime checks limits before it starts each round and tool batch. It stops before a batch that exceeds the remaining tool call limit or cannot get a follow-up round. It retries a transient provider failure only before it sends nonempty text or accepts a complete round. A retry uses the original request and waits for the provider delay. The deadline also applies during this wait.

## Security and privacy

Provider adapters validate external payloads and assemble tool argument fragments before they create runtime events. The runtime executes calls only from a completed round. It rejects the full set of calls when a call ID is empty or repeats in the turn. Unknown tools, invalid arguments, and handler exceptions give error results with the same call ID. The runtime uses fixed error messages for exceptions. The host can display model text as data.

The registry passes a copy of the validated arguments and the declared effects to the host policy. It runs the handler only after an explicit allow decision and a successful start record. A failed result record stops execution before the next call or round. Tool handlers must return text that is safe to record and send to the provider.

The last user message starts the active turn. Earlier user messages start closed turns. The runtime keeps messages before the first user message, system instructions, and all messages in the active turn. If the input has no user message, the runtime keeps all its messages. Trimming does not change the supplied conversation history.

Cancellation stops new provider rounds and tool calls. The runtime signals an active provider, permission check, or handler. It waits for an active handler and its records before it emits the final event. A handler must settle only after it stops or accounts for its effects.

## Verification

| Scenario | Expected result | Verified by |
| --- | --- | --- |
| The provider streams text and reports success | The host sees text in order and one final event | Runtime tests with a fake provider |
| The stream ends early or throws | The host gets a final event with the partial text | Runtime tests with a fake provider |
| A completed round contains two valid calls | The runtime runs the handlers in order and returns both results with their call IDs | Runtime tests with a fake provider |
| A call has invalid arguments or arrives in an incomplete round | The runtime does not call the handler | Runtime tests with a fake provider |
| The host denies a valid call or cannot save its start record | The runtime does not call the handler | Runtime tests with a fake policy and recorder |
| The host cannot save a result | The runtime ends the turn before the next call or round | Runtime tests with a fake recorder |
| Old turns make the request too large | The runtime keeps the newest turns that fit and keeps tool exchanges together | Runtime tests with a fake token estimator |
| The required input is too large or the estimate fails | The runtime reports a context error before it starts the provider round | Runtime tests with a fake token estimator |
| The host cancels during a tool call | The active handler gets the signal and the next call does not start | Runtime tests with a fake handler |
| The provider reports a transient failure | The runtime retries only before visible output or a complete round, and only within the retry and time limits | Runtime tests with a fake provider |
| A round, call, or output limit is reached | The runtime reports the limit and preserves text already sent | Runtime tests with a fake provider |

## Trade-offs and alternatives

Use async iteration so the host can read events as they arrive. A single result promise would make the host wait for the full reply. [ADR 0003](../adr/0003-turn-stream.md)

Compile each tool schema at registration. Use the same schema to describe the tool to the provider and validate the model arguments. [ADR 0004](../adr/0004-tool-validation.md)

Wait for each tool record at the point where it protects execution or delivery. [ADR 0005](../adr/0005-tool-record-order.md)

Drop whole closed turns to keep the active input and its tool exchanges together. [ADR 0006](../adr/0006-context-budget.md)

Use one deadline for the turn and wait for work that can change state. [ADR 0007](../adr/0007-turn-stop-rules.md)

## Open questions

None for the current runtime contract.
