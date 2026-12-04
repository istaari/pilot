# ADR 0006 — Trim whole turns to fit the context budget

- **Status** Accepted
- **Date** 2026-12-04
- **Relates to** [Agent runtime technical design](../specs/agent-runtime.md)

## Context

The runtime must fit each provider request in the model context window. The model needs the current input and each tool call with its result. A tool result can make the next request larger.

## Decision

Before each provider round, subtract the output allowance from the model context limit. Use the token estimator that the host supplies for the selected model. Drop whole closed turns, oldest first, until the input fits. Keep system instructions and the active turn. End the turn with a context error when the required input is too large.

## Alternatives

| Alternative | Why rejected |
| --- | --- |
| Drop one message at a time | The request can lose the input for a reply or separate a tool call from its result. |
| Estimate tokens from a fixed character count | Models can use different token counts for the same text. The count also depends on how the adapter sends messages and tools. |

## Consequences

The host supplies the model limits and an estimate that covers messages, tool schemas, and provider framing. The runtime sends the output allowance as the maximum output size for the round. Trimming changes only the requests in the active turn.
