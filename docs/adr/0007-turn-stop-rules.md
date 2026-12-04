# ADR 0007 — Bound turn execution and provider retries

- **Status** Accepted
- **Date** 2026-12-04
- **Relates to** [Agent runtime technical design](../specs/agent-runtime.md)

## Context

A turn can make multiple provider requests and tool calls. The host needs to stop a turn when a limit expires or the user cancels. A retry can repeat output or continue an exchange that already ran tools.

## Decision

Apply one deadline and one set of limits to the turn. Signal the provider, policy, and active tool handler when the host cancels or the deadline expires. Wait for active handlers and record writes to settle. Retry only when the provider marks a failure as transient and the turn has sent no text and accepted no complete round. Keep the same model and honor the provider delay within the turn deadline.

## Alternatives

| Alternative | Why rejected |
| --- | --- |
| Give every round a new deadline | Repeated rounds can exceed the time the host permits for the turn. |
| Retry all provider failures | A permanent failure can waste the retry budget. A failure after visible output or a complete round can repeat work. |
| Return immediately while a tool handler is still active | A tool can still change the workspace after the host sees the turn end. |

## Consequences

The host supplies the time, round, tool call, tool output, and retry limits. Provider adapters and tool handlers receive an abort signal. Tool handlers must release their resources before they settle. The final turn event reports the stop reason and any text already sent.
