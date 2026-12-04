# Model provider technical design

- **Status** Accepted
- **Owner** Pilot maintainers
- **Date** 2026-12-04
- **Relates to** [Architecture](../architecture.md#provider-contract), [transport decision](../adr/0008-provider-transport.md), and [retry decision](../adr/0007-turn-stop-rules.md)

## Context and responsibility

The providers package converts a runtime round to an Ollama chat request or a Codex Responses request. The runtime executes tools and controls retries.

## Public contract

| Operation | Input | Result | Failure |
| --- | --- | --- | --- |
| `createOllamaProvider` | Optional loopback server URL | Runtime provider for `/api/chat` | Invalid endpoint |
| `createCodexProvider` | Optional full Responses endpoint and key variable name | Runtime provider for the selected endpoint | Invalid endpoint or key configuration |
| `streamRound` | Model, messages, tools, token limit, and signal | Text segments and one final event | The final event gives a safe error category |

## Data model

The final event can include input and output token counts. A failed event contains a category for authentication, rate limit, transport, context limit, unsupported model, or protocol. A broken stream gives an incomplete result. The runtime keeps text it already sent.

An Ollama call gets a unique ID if the server omits it. A Codex result uses the original call ID. A Codex reasoning item can contain encrypted data. Keep this data with the assistant message and restrict its use to the same endpoint and model.

## Interactions

The adapter sends the conversation and reads text as it arrives. It releases tool calls only when the provider confirms completion. After a tool runs, the next request includes its result.

## Security and privacy

Use direct connections. Use a numeric loopback address for local HTTP. Map localhost to a loopback address before connecting. Use HTTPS for remote Codex endpoints. Use `OPENAI_API_KEY` for the official endpoint. For a custom endpoint, set `api_key_env` to the name of a dedicated key variable. Supply the full Responses URL without a query or fragment. Reject redirects to other origins. Keep response bodies, credentials, and prompts out of error messages.

## Verification

Use local protocol fixtures. Check split stream records, tool results, key selection, redirects, interrupted streams, and rate limits. [Implementation plan](../plan/pilot-implementation.md#connect-model-providers)

## Trade-offs and alternatives

Direct HTTP gives both adapters the same connection policy. The package maintains the stream parsers. [ADR 0008](../adr/0008-provider-transport.md)

## Open questions

None for Tasks 9–12.
