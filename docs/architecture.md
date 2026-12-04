# Pilot architecture

## 1. Introduction and goals

Pilot is a local coding agent. It helps developers inspect, change, and test code from a terminal or a script.

### Quality goals

| Goal | Intended result |
| --- | --- |
| Reuse | Let other applications use the agent runtime and orchestrator independently. |
| Restricted access | Give the user control over file changes, commands, and command network access. |
| Recovery | Make uncertain effects visible after an interruption. |
| Coordination | Let workers make changes in parallel and verify their combined result. |

### Stakeholders

| Stakeholder | Need |
| --- | --- |
| Developer | Review proposed changes, approve operations, and resume work. |
| Script author | Run one prompt and read events and exit status. |
| Package consumer | Reuse the runtime or orchestrator through public interfaces. |

This document describes the proposed design. Section 2 lists confirmed requirements. Section 9 records the status of decisions. [arc42 template](https://arc42.org/overview/)

## 2. Constraints

### Confirmed requirements

| Area | Requirement |
| --- | --- |
| Runtime | Use Bun and TypeScript. Keep the agent runtime and orchestrator reusable as separate workspace packages. |
| Model access | Support local Ollama and OpenAI Codex through direct adapters. Require an API key for Codex. |
| Endpoints | Permit a user-configured Codex endpoint and key. |
| Commands | Support native shell commands on macOS, Linux, and Windows. Ask before a command uses the network. |
| Workers | Give each agent a separate Git worktree and branch. Include permitted saved edits in the starting snapshot. |
| Models | Permit model changes between turns at the same provider and endpoint. |
| Recovery | After a crash, wait for the user to restart unfinished work. |
| Retention | Remove eligible local records, worktrees, and branches after seven days of inactivity. |

## 3. Context and scope

```mermaid
flowchart LR
    User["Developer or script"] -->|"Prompt and approvals"| Pilot["Pilot CLI host"]
    Pilot -->|"Model requests"| Ollama["Local Ollama API"]
    Pilot -->|"Model requests"| Codex["OpenAI Responses endpoint"]
    Pilot -->|"Session records"| State["Private local state"]
    Pilot -->|"Approved commands"| Sandbox["OS sandbox"]
    Sandbox -->|"Scoped file access"| Workspace["Local workspace and worktrees"]
    Pilot -->|"Managed Git operations"| Workspace
```

### CLI

| Command | Function |
| --- | --- |
| `pilot` | Start an interactive session with one agent. |
| `pilot --multi` | Start an interactive session with worker delegation. |
| `pilot run "<prompt>"` | Run one turn and exit. Read the prompt from an argument or standard input. |
| `pilot run --multi "<prompt>"` | Run one turn with worker delegation and exit. |
| `pilot resume <session-id>` | Open a saved main session in its recorded workspace and mode. |
| `pilot sessions` | Show saved main sessions, turn status, and expiration dates. |
| `pilot config show` | Show active settings and their sources. Remove secret values. |
| `pilot doctor` | Check settings, key availability, endpoint access, and sandbox capabilities. Send no workspace data. |

Use `--workspace` and `--profile` to select the workspace and profile. Use `--read-only` to disable edits and commands. Use `--no-save` for in-memory session and graph records.

Require a Git repository with a committed `HEAD` for `--multi`. The worker limit defaults to two. Use `--max-parallel 1` to run one worker at a time. [ADR 0001](adr/0001-orchestration.md)

### Terminal and script interfaces

Require a terminal for interactive sessions. Use terminal scrollback for the transcript. Provide an editable multiline prompt and input history. Stream replies and show tool activity. Identify worker progress by task ID.

Show status with text labels. Make each action available from the keyboard. During a turn, `Ctrl+C` cancels the turn and its workers. Return to the prompt after cleanup. Report changes with an uncertain result.

Use `/help` to show the session controls. Use `/exit` to close an idle session. Use `/model` between turns to select a model at the same endpoint. If a terminal is unavailable, show the `pilot run` command.

The terminal and one-shot interfaces receive the same runtime events. One-shot runs use the approval rules in [Security and permissions](#security-and-permissions).

With `--json`, write structured events to standard output. Write diagnostics to standard error. Identify worker events by graph, task, and attempt. Report graph and tool results separately from the turn status.

Return exit code 0 for a complete turn. Return a nonzero code for a failed or incomplete turn. Return code 130 for interruption.

## 4. Solution strategy

Keep the agent runtime and orchestrator independent of Git, the terminal, and each model API. The CLI connects the packages at startup. [Building block view](#5-building-block-view)

Use Git commits to record each worker's starting state. This lets dependent tasks use the approved changes from their prerequisites. [Multi-agent orchestration](#3-multi-agent-orchestration)

## 5. Building block view

| Package | Responsibility | Public interfaces |
| --- | --- | --- |
| `@pilot/cli` | Load settings and keys. Display events and receive approvals. | CLI commands, approval interface, local stores. |
| `@pilot/agent-runtime` | Run turns, select context, and execute tools. | Turn and session interfaces, provider contract, tool registry, policy and store contracts. |
| `@pilot/orchestrator` | Validate graphs. Start ready tasks and record their results. | Task graphs, task runner, graph store, progress events. |
| `@pilot/coding-agent` | Supply repository context, tools, sandbox controls, and Git worktree controls. | Coding tools, worker runner, optional delegation interface. |
| `@pilot/providers` | Translate requests, streams, and tool results. | Ollama and Codex adapters. |

Keep Bun APIs in the CLI and coding agent. Keep provider SDKs in the provider adapters. Import packages through their public exports.

The runtime accepts a provider, tools, policy, and store. The orchestrator accepts a task runner and a graph store. Both support in-memory stores. In multi-agent mode, the CLI connects the orchestrator to the coding agent's worker runner.

Arrows point from each package to its dependency. Solid arrows show runtime imports. Dashed arrows show type imports.

```mermaid
flowchart TD
    CLI["@pilot/cli"] --> Coding["@pilot/coding-agent"]
    CLI --> Orchestrator["@pilot/orchestrator"]
    CLI --> Providers["@pilot/providers"]
    CLI -.-> Runtime["@pilot/agent-runtime"]
    Coding --> Runtime
    Providers -.-> Runtime
```

### Workspace layout

Declare the Bun workspaces in the root `package.json`. Record dependency versions in `bun.lock`. Use `tsc --noEmit` for type checks.

```text
pilot/
├── package.json
├── bun.lock
├── tsconfig.base.json
├── apps/
│   └── cli/
├── packages/
│   ├── agent-runtime/
│   ├── orchestrator/
│   ├── coding-agent/
│   └── providers/
│       └── src/
│           ├── ollama.ts
│           ├── codex.ts
│           ├── http.ts
│           ├── protocol.ts
│           └── index.ts
└── docs/
    ├── architecture.md
    ├── adr/
    └── plan/
```

### Provider contract

| Operation | Input | Output |
| --- | --- | --- |
| Describe model | Model selection and trusted settings. | Exact model ID, context limit, output limit, and capabilities. |
| Start model round | Model settings, ordered messages, tool definitions, and cancellation signal. | Text events and one final event for success, incomplete response, or error. |

Use provider metadata when available. Use explicit limits from trusted settings when necessary. Check model capabilities before each coding turn.

A complete response contains assistant text, ordered tool calls, a stop reason, and usage when available. Each tool call has a stable ID, a name, and structured arguments. Assemble argument fragments before returning a complete call. Use its ID in the result.

| Adapter | Endpoint | Tool call handling |
| --- | --- | --- |
| Ollama | Native `POST /api/chat` on a loopback server. | Assemble the streamed JSON records. Assign call IDs when necessary. Return tool messages in call order with their names. [Ollama API](https://docs.ollama.com/api/chat) · [Tool calls](https://docs.ollama.com/capabilities/tool-calling) |
| OpenAI Codex | Responses API. | Use a model with tool support. Return `function_call_output` with the original `call_id`. Use `store: false`. Send required history, with encrypted reasoning items when required. [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create) · [Tool calls](https://developers.openai.com/api/docs/guides/function-calling) |

Map errors to shared categories for authentication, rate limit, transport, context limit, unsupported model, and protocol errors. The runtime controls retries. [Provider technical design](specs/providers.md)

### Coding tools

The coding agent resolves the workspace from the selected path. By default, use the nearest Git worktree root. Use the current directory when there is no worktree. Show the resolved root. Resolve tool paths from each agent's worktree in multi-agent mode.

Read project guidance from the root `AGENTS.md` through the file policy. Use ignore rules for file discovery. Apply access exclusions on each file operation. Use relative paths in model requests and tool results.

The host registers tools when it starts a session. Each definition has a name, description, JSON Schema, declared effects, and handler. Use schemas both adapters can represent. Send names, descriptions, and schemas to the model. Offer only tools that the policy can permit.

| Tool | Function |
| --- | --- |
| `list_files` | List permitted workspace paths. |
| `search` | Return matching paths and lines within configured limits. |
| `read_file` | Read a specified range from a permitted text file. |
| `apply_patch` | Apply an approved patch after a check of paths and expected contents. Report conflicts and partial changes. |
| `run_command` | Run an executable with arguments, a working directory, and an optional network request. Return limited output and an exit status. |
| `run_task_graph` | Run the main agent's task graph in multi-agent mode. Return the graph report. |

## 6. Runtime view

### 1. Agent turn

**Trigger**

The host receives a user prompt or a worker task. Run one turn at a time in each session.

**Steps**

1. Select one model for the turn and its workers. Record the turn input.
2. Estimate the size of the instructions, input, history, and tool definitions. Reserve space for output.
3. Drop the oldest closed turns first when necessary. Keep the active turn. Keep each tool call and its result together.
4. Send the request and stream the response. Save the complete response. Process its complete tool calls in order.
5. Check each call's input and scope. Apply policy and request approval when necessary. Follow the record rules. [Approval rules](#approval-rules) · [Records](#records)
6. Send each tool result with its call ID in the next model round.
7. At the end of the turn, record the final response and status.

Use separate result statuses for success, denial, invalid input, failure, timeout, and cancellation. Limit tool output and mark truncated output.

```mermaid
sequenceDiagram
    participant Host
    participant Runtime as Agent runtime
    participant Store as Session store
    participant Model as Provider adapter
    participant Tool as Tool executor

    Host->>Runtime: Start turn
    Runtime->>Store: Record input
    loop Each model round
        Runtime->>Model: Send context and tool definitions
        Model-->>Runtime: Stream text and return response
        Runtime->>Store: Record complete response
        opt Complete tool call
            Runtime->>Tool: Check input and scope
            Tool->>Host: Get permission decision
            Host-->>Tool: Return decision
            alt Operation allowed
                Runtime->>Store: Record start for a state change
                Runtime->>Tool: Run approved operation
                Tool-->>Runtime: Return tool result
            else Operation denied
                Tool-->>Runtime: Return denial
            end
            Runtime->>Store: Record tool result
        end
    end
    Runtime->>Store: Record turn status
    Runtime-->>Host: Return turn result
```

**Failure behavior**

Stop with a context error when the required input exceeds the limit. Report an incomplete turn when it reaches a time, model round, tool call, or output limit. Mark interrupted response text as partial.

Retry transient provider errors only before the runtime sends text to the user or accepts a complete response. Apply the retry limit, deadline, and provider delay. Keep the selected model when the provider fails.

Stop execution if the start record fails. On cancellation, stop new calls and signal the provider and workers. Stop or account for active commands before releasing workspace access.

### 2. Approved command

**Trigger**

An agent calls `run_command`.

**Steps**

1. Check the command scope and request approval. Record the start and prepare a private copy of the permitted files.
2. Run the command in the OS sandbox with writable scratch space. Use the native shell for pipes, redirects, and scripts. [Shells and sandbox backends](adr/0002-sandbox.md#decision)
3. Collect output and exit status within the time and output limits. After success, validate regular-file changes. Copy back only permitted changes after checking the worktree.

```mermaid
sequenceDiagram
    actor User
    participant Host as Pilot host
    participant Sandbox as OS sandbox
    participant Command as Command process

    Host->>User: Show command and scope
    User-->>Host: Approve
    Host->>Host: Record start and prepare permitted files
    Host->>Sandbox: Start approved command
    Sandbox->>Command: Apply file and network limits
    Command-->>Host: Send output and exit status
    Host->>Host: Check and apply permitted changes
```

**Failure behavior**

Deny the operation if approval or the required sandbox capability is unavailable. Stop the process tree on timeout or cancellation. Report a file conflict if the worktree differs from the approved input.

### 3. Multi-agent orchestration

**Trigger**

In multi-agent mode, the main agent divides the prompt into tasks and identifies their prerequisites. It calls `run_task_graph` to submit the graph. Each task has an ID, a brief, an expected result, input data, prerequisites, and requested tool capabilities.

**Prepare the integration branch**

1. At session start, create an integration worktree and branch from the selected checkout's `HEAD`.
2. Read the selected checkout and index through the Git worktree manager. Capture permitted saved edits, deletions, and nonignored new files. Use the saved file contents for paths with staged and unstaged changes.
3. Show the base commit and changed paths. Commit the snapshot on the integration branch. Use `HEAD` if the snapshot has no changes.

Use a new session to include edits saved after the snapshot. The main agent reads the integration worktree. The coding host writes to the integration branch.

**Run the task graph**

1. Record the graph base at submission. Check task IDs, dependencies, cycles, capabilities, and configured limits. Keep the graph fixed during execution.
2. Start ready tasks in submission order up to the worker limit. Give each attempt a new session, worktree, branch, and scratch space.
3. Start independent tasks at the recorded graph base. Start dependent tasks at the accepted integration head.
4. Give each worker its task input, project guidance, and results from its direct prerequisites. Apply the parent session's file exclusions.
5. Check the completed worker turn. Verify the reported edits or commands against its tool records.
6. Integrate approved changes. Return the saved graph report to the main agent. [Records](#records)

A task is ready when it has no prerequisites or all of its prerequisites have accepted results.

The task runner receives the task, prerequisite results, attempt ID, and cancellation signal. It returns a status and limited output. On failure, it can request a retry, block dependent tasks, or stop dispatch. A result can include a summary, file references, and an integration commit. Resolve references in the receiving worker's worktree and check access.

Limit tasks per graph, total tasks per turn, retry attempts, and elapsed time. Give attempts only the time left in the parent turn. Send graph and task progress to the host.

**Integrate changes**

1. Wait for the worker's processes to stop. Require a clean integration worktree at its recorded head.
2. Show the worker diff and target branch. Apply approval to the exact changes and integration head.
3. Check the approved changes again. Commit them on the worker branch.
4. Prepare a merge candidate against the approved head. Keep the integration branch at that head before verification.
5. Run configured checks on a read-only copy with writable scratch space. Apply command approval and sandbox rules.
6. Publish the verified candidate only if the integration head still matches the approved head. Record the result.
7. Report the checks, final branch, and commit. A task with no changes can return its report without a merge.

The user can review the final branch or merge it into their checkout.

```mermaid
sequenceDiagram
    participant Parent as Main agent
    participant Scheduler as Orchestrator
    participant A as Worker A
    participant B as Worker B
    participant Host as Coding host

    Parent->>Host: Call run_task_graph
    Host->>Scheduler: Submit graph and task runner
    par Task A is ready
        Scheduler->>Host: Dispatch A
        Host->>A: Start at graph base
        A-->>Host: Return changes
    and Task B is ready
        Scheduler->>Host: Dispatch B
        Host->>B: Start at graph base
        B-->>Host: Return changes
    end
    Host->>Host: Integrate approved changes one at a time
    Host-->>Scheduler: Return accepted task results
    Scheduler->>Scheduler: Record task results
    Scheduler->>Host: Start task C at accepted head
    Host-->>Scheduler: Return task C result
    Scheduler-->>Host: Return graph report
    Host-->>Parent: Return tool result
```

**Failure behavior**

Block dependent tasks when a prerequisite fails. Keep the last accepted integration commit when a merge conflicts, approval is denied, or a check fails. Keep the worker worktree and branch for review.

Clear a failed merge only when its changes account for all worktree changes. Stop dispatch and integration when the integration state is uncertain. Independent tasks can continue while that state is known.

Retry a transient task failure only when the runner can confirm that retry is safe. Assign a new attempt ID to each retry. On cancellation, stop dispatch, cancel active attempts, and record their results.

## 7. Deployment view

Each CLI invocation runs the workspace packages in one Bun process on the developer's machine. Native commands and their child processes run on that machine under the OS sandbox. [Platform backends](adr/0002-sandbox.md#decision)

## 8. Crosscutting concepts

### Configuration

Use TOML in the OS user configuration directory. Require a selected profile or a default profile.

| Setting | Function |
| --- | --- |
| `default_profile`, `profiles.<name>` | Select `ollama` or `codex`, an initial model, an endpoint, and supported model options. |
| `turn` | Set limits for time, model rounds, tool calls, output tokens, and tool output. |
| `orchestration` | Set worker and task limits. Specify integration checks in user configuration. |
| `workspace.exclude` | Exclude paths from file access and model context. |

Use the CLI option when present. Otherwise, use the user setting or the built-in default, in that order. Then apply workspace restrictions. A workspace `.pilot/config.toml` can add exclusions or reduce limits. Use trusted host settings for profiles, endpoints, and permission grants. Read keys from the environment. Reject unknown or invalid settings.

### Security and permissions

Treat model output, repository guidance, and tool results as untrusted data. Apply policy before use. Only the host grants permissions.

#### Approval rules

| Operation | Default | Information shown |
| --- | --- | --- |
| Read, list, or search permitted files | Allow | The tool uses the file scope. |
| Apply a patch | Ask | Paths and proposed changes. |
| Run a command | Ask | Executable, arguments, working directory, and sandbox scope. |
| Create the initial snapshot and worker worktrees | Allow in multi-agent mode | The host selects managed paths and branch names. |
| Commit and integrate worker changes | Ask | Task ID, exact diff, and target branch. |
| Access files outside scope | Deny | Report the access error. |
| Use the network from a command | Deny by default | Ask for approval for that command and its network scope. |

Show one approval at a time. Include the task ID for a worker operation. Accept an explicit decision. Apply it only to the prepared operation. Check the scope again at execution time. Deny an operation if it needs approval and the interface cannot ask.

One-shot runs can inspect permitted files. With `--multi`, they can also create the starting snapshot and worktrees for read-only workers. Deny edits, commands, and integration that need approval.

#### Files, processes, and network access

Check file access at the time of use. Prevent links and path replacement from giving access to excluded files, credentials, Git metadata, or Pilot state.

Give commands only permitted files, scratch space, and required runtime files. Use an environment allowlist. Hold the workspace lock until the sandbox stops or accounts for the process tree. Disable a tool when the host cannot enforce its boundary. Report sandbox capabilities in `pilot doctor`.

Ask “Allow this command to use the internet?” for a network request. Show the command and the network scope. Apply the grant only to that invocation and its process tree. End access on exit, timeout, cancellation, or host loss. Deny the request if the host cannot enforce the limit.

The Git worktree manager has separate access to managed Git metadata. Restrict its writes to Pilot paths and refs. Disable hooks, external helpers, and network access. Stage only paths permitted by the snapshot or task policy.

#### Provider keys and endpoints

Show the provider and endpoint before sending model data. Selecting a profile authorizes sending the prompt and allowed context to that endpoint. Provider requests use a host connection separate from tool network access.

Ollama uses `http://127.0.0.1:11434` by default. Connect to a loopback address. The local API needs no key. The Ollama operator controls whether the server uses a cloud model. [Ollama authentication](https://docs.ollama.com/api/authentication)

Use `OPENAI_API_KEY` at the official Codex endpoint. For a custom Responses API endpoint, require a dedicated environment variable named by `api_key_env`. Use HTTPS for remote endpoints. For HTTP, confirm a loopback connection before sending data. Reject credentials in URLs and redirects to another origin. [OpenAI API authentication](https://developers.openai.com/api/reference/overview)

Keep credentials out of configuration files, subprocesses, diagnostics, and records. Keep raw provider messages out of diagnostics. Remove known secrets from tool output before display, storage, or transmission. Escape terminal control characters in untrusted output.

### Local state and recovery

#### Records

Append versioned events to private files for sessions and graphs. Allow one writer per session. Save the transcript, decisions, results, and provider data required for the current model selection. Only the selected adapter reads its replay data.

| Record | Time to save |
| --- | --- |
| Turn input, status, and model | At turn start and when status changes. |
| Tool start and result | Save the start before a state change. Save the result before sending it to the model. |
| Worktree paths, refs, and ownership | Before creating or changing managed resources. |
| Graph and attempt | Save the parent session and call ID before dispatch. Save the worker session, attempt ID, branch, worktree, and base commit before worktree creation. |
| Task result and graph report | Save results before releasing dependent tasks. Save the graph report before returning it. |

With `--no-save`, keep session and graph records in memory. Keep local ownership and expiration records for managed Git resources.

#### Resume and model changes

Use the original workspace, profile, provider, and endpoint when the session resumes. In multi-agent mode, use the recorded integration worktree and branch. Load current credentials and permissions. Require a new session when the effective file scope changes.

Restore the last recorded model. Validate and record model changes between turns. After a change, start a new request chain with selected text from closed turns and limited tool summaries. Use provider replay data only from the current model selection. Use the default model for new sessions.

#### Crash recovery

Read committed records in order. Report a damaged final record. Stop when a committed record is corrupt.

Check tool and Git starts that have no recorded result. Compare managed refs and worktrees with the recorded results. Mark unconfirmed effects as uncertain. Distinguish an operation that stopped before execution from an operation with an uncertain result. Close each unresolved call with an interruption result before the next turn. Require a new request for further execution.

Keep completed results and mark unfinished attempts as interrupted. Preserve their worktrees and branches until cleanup. Report the paths. Resume the main session when the integration branch state is known. Start a new graph for unfinished work only after a user request. Request approval again for each new operation that needs it.

#### Cleanup

Use an advisory lock for each canonical workspace path. Remove an accepted worker's worktree only when it has no file changes or untracked files. Include ignored files in this check.

Record activity at session start, resume, and turn end. At CLI startup, expire inactive sessions seven days after the last activity. Show the expiration date with saved sessions and results.

Before cleanup, use the session and worktree locks. Check ownership, branch tips, and worktree file fingerprints again. Remove eligible records and resources. Keep active resources, resources with uncertain state, and resources that differ from their records. Report skipped resources and retain their cleanup records.

## 9. Architectural decisions

| Item | Status | Reference |
| --- | --- | --- |
| Schedule delegated work by task dependency | Accepted | [ADR 0001](adr/0001-orchestration.md) |
| Use native sandbox backends on all three platforms | Proposed design | [ADR 0002](adr/0002-sandbox.md) · [Platform implementation tasks](plan/pilot-implementation.md#run-native-commands-in-a-sandbox) |

## 10. Quality requirements

Use the acceptance checks to verify the quality goals and record the results. [Acceptance checks](plan/pilot-implementation.md#acceptance-checks)

## 11. Risks and technical debt

Apple marks `sandbox-exec` as deprecated. Its availability on future macOS versions is uncertain. [ADR 0002](adr/0002-sandbox.md)

A custom Codex endpoint can reject tool calls or response formats that the official endpoint supports. [Acceptance checks](plan/pilot-implementation.md#acceptance-checks)

### Open question

Which host versions can enforce the required file, network, and process limits? Record the supported capabilities after the platform tests.

## 12. Glossary

| Term | Meaning |
| --- | --- |
| Attempt | One execution of a worker task. |
| Integration branch | The managed Git branch that contains approved worker changes. |
| Model round | One request to the provider and its response. |
| Session | One agent's conversation and provider settings. |
| Snapshot | The recorded starting files and commit for a multi-agent session. |
| Task graph | Tasks and the prerequisites that control their start order. |
| Turn | Work that starts with one prompt or worker task and can use several model rounds. |
| Worktree | A Git checkout directory that shares repository data with other checkouts. |
