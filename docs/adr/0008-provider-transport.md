# ADR 0008 — Use direct HTTP streams for model rounds

- **Status** Accepted
- **Date** 2026-12-04
- **Relates to** [Provider technical design](../specs/providers.md)

## Context

The two providers use different stream formats. Credentials and prompts must stay at the selected endpoint.

## Decision

Send each request directly to its endpoint. Parse the native stream in the adapter. Use one transport to check destinations, handle cancellation, and classify failures.

## Alternatives

| Alternative | Why rejected |
| --- | --- |
| Use one SDK per provider | Each SDK would need its own redirect and retry controls. |
| Follow redirects automatically | A redirect can send the prompt or key to a different origin. |

## Consequences

The runtime controls retries. Each adapter needs protocol tests when its provider changes the stream format.
