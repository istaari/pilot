# ADR 0005 — Record tool execution in order

- **Status** Accepted
- **Date** 2026-12-04
- **Relates to** [Agent runtime technical design](../specs/agent-runtime.md)

## Context

The host controls tool permissions and stores tool records. The runtime must stop when the host cannot confirm that it saved a required record.

## Decision

Require a host policy and recorder for each tool registry. Ask the policy about the validated call. Save a start record before the handler runs. Save the result before the next tool call or provider round.

## Alternatives

| Alternative | Why rejected |
| --- | --- |
| Save all records after the turn | A crash can leave a tool effect with no record. |
| Put permission checks in each handler | A handler can skip a check or apply the checks in a different order. |

## Consequences

Each tool call waits for authorization and the required record writes. A failed start write blocks execution. A failed result write stops the turn. The last start record can identify an operation with an uncertain result.
