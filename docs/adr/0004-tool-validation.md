# ADR 0004 — Validate tool arguments with the registered JSON Schema

- **Status** Accepted
- **Date** 2026-12-04
- **Relates to** [Agent runtime technical design](../specs/agent-runtime.md)

## Context

Providers need tool schemas to describe valid input. Tool handlers also need a check before they act on model input.

## Decision

Use a JSON Schema that requires an object for each tool. Compile the schema with Ajv at registration. Validate arguments before a handler runs. Keep the argument values as received.

## Alternatives

| Alternative | Why rejected |
| --- | --- |
| Write a separate argument check for every tool | The check and the schema can give different results for the same input. |
| Compile the schema for every call | Repeated calls would compile the same schema again. |

## Consequences

The host finds invalid schemas at registration. Each call uses the registered schema for validation. The registry adds Ajv as a runtime dependency.
