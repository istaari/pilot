# ADR 0003 — Stream turn events with async iteration

- **Status** Accepted
- **Date** 2026-12-04
- **Relates to** [Agent runtime technical design](../specs/agent-runtime.md)

## Context

Pilot hosts need to display model text as it arrives and get one final status. Provider adapters and hosts need a shared event contract.

## Decision

Use async iteration for provider round events and runtime turn events. Send the final status as an event in the same stream.

## Alternatives

| Alternative | Why rejected |
| --- | --- |
| Return a promise with the full reply | The host must wait for the full reply before it can display text. |
| Use a callback for text and a promise for the result | The host must handle two paths for events from the same turn. |

## Consequences

Hosts can use one loop to read text and status in order. The consumer controls when it reads each event. It must read to the end to get the final status.
