# ADR 0001. Schedule delegated work by dependency

## Status

Accepted for the Pilot implementation plan.

## Context

A user gives Pilot one prompt. In multi-agent mode, the main agent can divide the work into tasks and specify which tasks need earlier results. Independent workers need isolated Git worktrees. A dependent worker needs the approved changes from its prerequisites.

## Reference patterns

### Codex CLI

A prompt can ask Codex to spawn workers with focused tasks. In this workflow, the parent waits for the requested findings and combines them. [Codex subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)

```mermaid
sequenceDiagram
    actor U as User
    participant P as Codex parent
    participant A as Worker A
    participant B as Worker B
    U->>P: Review the change with subagents
    P->>A: Spawn with code review task
    P->>B: Spawn with test review task
    Note over P,B: Workers run in parallel
    A-->>P: Code review findings
    B-->>P: Test review findings
    P-->>U: Combined review
```

### OpenCode

The `subagent` call starts a background child session and returns its ID. The parent can continue working. OpenCode sends the parent a report when the child goes idle. [OpenCode tools](https://opencode.ai/docs/tools/#subagent)

```mermaid
sequenceDiagram
    actor U as User
    participant P as OpenCode parent
    participant S as Child session
    U->>P: Investigate a change
    P->>S: Call subagent with a task prompt
    S-->>P: Return session ID immediately
    P->>P: Continue other work
    S-->>P: Send report when the child goes idle
    P-->>U: Summarize findings
```

### OpenHands SDK

The SDK example assigns two independent tasks to specialists in parallel. The parent then assigns a follow-up using both results. [OpenHands delegation example](https://github.com/OpenHands/software-agent-sdk/blob/main/examples/01_standalone_sdk/25_agent_delegation.py)

```mermaid
sequenceDiagram
    actor U as User
    participant P as Parent agent
    participant T as OpenHands task tools
    participant A as Specialist A
    participant B as Specialist B
    U->>P: Run two investigations then combine findings
    P->>T: Request two tasks in parallel
    T->>A: Start investigation A
    T->>B: Start investigation B
    A-->>T: Return findings A
    B-->>T: Return findings B
    T-->>P: Deliver worker results
    P->>T: Assign follow-up using both results
    T-->>P: Return combined report
    P-->>U: Share report
```

## Decision

Use a task graph with explicit prerequisites in Pilot. The main agent derives tasks from the user prompt and submits them through `run_task_graph`. Each task specifies its expected outcome and prerequisites.

The orchestrator validates the graph and starts ready tasks up to the worker limit. Use `--multi` to enable delegation. The limit defaults to two workers. Use `--max-parallel` to override the limit for a run.

Each worker attempt gets a separate session, Git worktree, and branch. The coding host integrates approved changes one branch at a time. A dependent worker starts from the accepted integration head after its prerequisites succeed. [Pilot architecture](../architecture.md#3-multi-agent-orchestration) · [Pilot implementation plan](../plan/pilot-implementation.md#phase-4--parallel-work-and-integration)

```mermaid
flowchart TD
    P["User prompt"] --> M["Main agent defines tasks and dependencies"]
    M -->|run_task_graph| S["Orchestrator validates graph<br/>Default limit is two workers"]
    S --> A["A · Update login<br/>Worktree A"]
    S --> B["B · Update dashboard<br/>Worktree B"]
    A --> I["Integrate approved changes<br/>One branch at a time"]
    B --> I
    I -->|Both changes integrated| C["C · Test combined code<br/>New worktree"]
    C --> R["Report test result and integration branch"]
```

## Consequences

- Workers can edit and test independently. The integration queue applies approved changes in order.
- If a prerequisite fails, the orchestrator blocks dependent tasks. The coding host retains the worker branch for review if a merge conflicts or verification fails.
- Each submitted graph stays fixed during execution. The main agent can submit a new graph for additional work.
