# Pilot architecture

## Confirmed requirements

- Pilot is a coding agent harness for the terminal. Codex, Claude Code, and OpenCode inform the design.
- Support three providers only. These are Ollama, OpenAI Codex, and Anthropic Claude.
- Use one provider interface and a separate adapter for each provider.
- Define how Pilot runs the agent, executes tools, manages context and sessions, and applies security controls.
- Define the command-line interface (CLI), configuration, model selection, and authentication.
- Keep the design simple. Give each module a clear responsibility and a small interface.
- OpenRouter and LiteLLM are out of scope. This document covers architecture only.

The repository README describes Pilot as an open-source, model-agnostic coding agent harness. It has no runtime code. The numbered sections give proposed decisions. The final section lists open questions.

## 1. System structure

Run Pilot as one local process per CLI invocation. The CLI loads configuration and connects the modules. The agent owns the execution loop. A provider adapter exchanges messages with one model. The tool executor controls all local actions that a model requests.

| Approach | Trade-off |
| --- | --- |
| **One local process with model API adapters** | Pilot uses the same tool and session rules for all three providers. Each adapter must translate its API format. This is the proposed design. |
| Wrap each provider's agent CLI | Pilot can reuse existing agent behavior. It must also reconcile separate tool controls, prompts, and session formats. |
| Run a local agent service | Multiple clients can share a process. Pilot must manage a service, a client protocol, and the service lifetime. |

```mermaid
flowchart LR
    User["User or script"]

    subgraph Pilot["Pilot CLI process"]
        CLI["CLI"]
        Config["Configuration"]
        Agent["Agent loop"]
        Context["Context builder"]
        Sessions["Session store"]
        Provider["Provider interface"]
        OllamaAdapter["Ollama adapter"]
        CodexAdapter["Codex adapter"]
        ClaudeAdapter["Claude adapter"]
        Tools["Tool registry and executor"]
        Policy["Permission policy"]
        Sandbox["Sandbox"]

        CLI --> Config
        CLI --> Agent
        Agent --> Context
        Agent --> Sessions
        Agent --> Provider
        Agent --> Tools
        Provider --> OllamaAdapter
        Provider --> CodexAdapter
        Provider --> ClaudeAdapter
        Tools --> Policy
        Policy -->|"Allow"| Sandbox
        Policy -.->|"Ask for approval"| CLI
    end

    State["Local session files"]
    Workspace["Workspace and tool processes"]
    Ollama["Local Ollama server"]
    OpenAI["OpenAI Responses API"]
    Anthropic["Anthropic Messages API"]

    User --> CLI
    Sessions --> State
    Sandbox --> Workspace
    OllamaAdapter --> Ollama
    CodexAdapter --> OpenAI
    ClaudeAdapter --> Anthropic
```

Use this logical directory structure. Directory names describe responsibilities. The implementation language can set the final layout.

```text
pilot/
├── docs/
│   └── ARCHITECTURE.md
└── src/
    ├── cli/                 Command entry points, module setup, output, approval prompts
    ├── config/              Configuration loading and validation
    ├── agent/               Execution loop, turn limits, cancellation
    ├── context/             Instruction selection and context limits
    ├── sessions/            Session records, storage, and recovery
    ├── providers/
    │   ├── contract/        Model requests, events, and errors
    │   ├── ollama/          Ollama API
    │   ├── codex/           OpenAI Responses API
    │   └── claude/          Anthropic Messages API
    ├── tools/               Tool definitions, registry, and executor
    └── security/            Permission policy and sandbox backends
```

Keep provider message formats inside their adapters. The agent reads and writes session records through the session store. The agent uses the tool executor for every tool call. The CLI presents events and collects approvals. The permission policy makes the decision, and the sandbox enforces the execution limits.

## 2. Agent execution and lifecycle

A **session** holds the conversation for one workspace and one model configuration. A **turn** starts with one user prompt. A **model round** is one request to the selected provider. One turn can contain several model rounds.

1. Resolve the workspace root and the effective configuration. Check the selected model, credentials, and sandbox capabilities.
2. Open a new session or resume a saved session. Record the user prompt and set the turn status to running.
3. Build the model request from the selected context and tool definitions. Start the response stream.
4. Show text as it arrives. Wait for a complete response before accepting tool calls. Treat text from an interrupted stream as partial output.
5. When the response contains tool calls, save the response. Process the calls in order and save each result. Send the results in the next model round.
6. When the provider returns a complete final response, save it and mark the turn complete. If a limit stops the turn, report the limit and mark the turn incomplete.
7. In an interactive session, wait for the next prompt. In a one-shot run, exit with a status code.

```mermaid
sequenceDiagram
    actor User
    participant CLI
    participant Agent
    participant Store as Session store
    participant Model as Provider adapter
    participant Tools as Tool executor
    participant Sandbox

    User->>CLI: Submit prompt
    CLI->>Agent: Start turn
    Agent->>Store: Record prompt and running status
    loop Until final response, stop, or limit
        Agent->>Model: Send context and tool definitions
        Model-->>Agent: Stream text and return a complete response
        Agent->>Store: Record complete response
        alt Response contains tool calls
            loop For each call in response order
                Agent->>Tools: Prepare complete call
                Tools->>Tools: Validate arguments and check policy
                opt Policy requires approval
                    Tools->>CLI: Show operation and scope
                    CLI->>User: Request approval
                    User-->>CLI: Approve or deny
                    CLI-->>Tools: Return decision
                end
                Tools-->>Agent: Return decision and operation scope
                alt Call is valid and allowed
                    opt Operation can change state
                        Agent->>Store: Record start before execution
                    end
                    Agent->>Tools: Execute approved operation
                    Tools->>Sandbox: Execute within limits
                    Sandbox-->>Tools: Return result
                    Tools-->>Agent: Return result with call ID
                else Call is invalid or denied
                    Agent->>Agent: Use the error or denial result
                end
                Agent->>Store: Commit tool result
            end
        else Final response
            Agent->>Agent: End turn
        end
    end
    Agent->>Store: Record terminal status
    Agent-->>CLI: Return turn status
```

Set limits for model rounds, tool calls per turn, elapsed time, output tokens per request, and tool output size. When the user interrupts the turn, cancel the provider request and stop sandboxed processes and their descendants. Record a cancelled or failed status when applicable.

Retry only transient provider failures before Pilot displays response text or accepts a complete response. Use a small retry limit and honor the provider's retry delay. The agent never retries a side-effecting tool call automatically. After a crash, a start record without a result marks the operation as uncertain. Resume with a new user prompt and report that uncertainty. An interrupted turn can leave changes on disk.

## 3. Tools

Register built-in tools when the CLI starts. Give each tool a unique name, a short description, a JSON Schema for inputs, declared effects, and a handler. Export only the names, descriptions, and schemas to the provider. Expose tools that the effective policy can permit. Registration uses a static list. Workspace files cannot register tools.

| Tool | Purpose |
| --- | --- |
| `list_files` | List paths within the workspace. |
| `search` | Search workspace text and return matching paths and lines. |
| `read_file` | Return a bounded range of a text file. |
| `apply_patch` | Apply a patch to permitted workspace paths. |
| `run_command` | Run a program with explicit arguments and a working directory. |

Use the same decision path for every call.

1. Resolve the tool name and validate its arguments. Check every target of a multi-file operation.
2. Determine the operation and its scope. Apply the permission policy to the resolved operation.
3. If the policy requires approval, request approval for this call. Stop the call if the user declines or no approval channel is available.
4. Return the decision and operation scope to the agent. If the operation can change state, the agent records its start before it requests execution. If the record fails, stop the call.
5. Execute the prepared operation within the approved scope. Return a result with the call ID, status, and bounded output. Identify output that Pilot truncated.

Use distinct results for success, invalid input, denial, execution error, timeout, and cancellation. Correlate each result with the model call that produced it. A denial consumes no execution permission and gives the model information for its next response.

## 4. Context and sessions

### Context for a model round

The context builder includes Pilot's instructions, the current user prompt, and selected conversation history. It includes bounded file content and tool results when the user or the model requests them within the allowed scope. It can read the root `AGENTS.md` through the file boundary. Treat that guidance as workspace data. Pilot's instructions and user intent take precedence. Workspace content cannot grant permissions.

Use the selected adapter's context limit and token estimate. Reserve space for the output and include tool schemas in the estimate. Drop the oldest complete turns when space is limited. Keep the current prompt and pending tool call and result groups intact. If the required context still exceeds the limit, stop with a context error. Keep the full saved transcript when the request uses only part of it.

### Session records and resume

Use a versioned, append-only event file per session in the user's state directory. Each session records its ID, canonical workspace root, profile, provider, model, endpoint identity, and effective file access scope. Events record prompts, responses, tool calls, decisions, results, and turn status. Store only the provider replay data that the selected adapter needs. Keep credentials out of saved records.

The agent writes session records through the session store. Allow one writer per session. Commit complete events in order. Commit each start record before a side effect and each result before the next model request. On recovery, report an incomplete trailing record and reconstruct state from committed events. Stop on corruption in a committed record. In `--no-save` mode, keep the same records in memory. A crash in this mode leaves no recovery record.

Resume only in the recorded workspace and with the recorded profile, provider, model, and endpoint. Reload current credentials and permissions. If the effective file access scope has changed, stop resume and tell the user to start a new session. This prevents saved tool output or provider replay data from bypassing current exclusions. Report interrupted work and record interrupted results for unresolved calls before accepting a new prompt. Distinguish calls that never started from calls with an uncertain outcome. The adapter preserves the ordering that its API requires. Saved approvals never authorize new calls.

## 5. Providers and authentication

### Shared provider interface

The agent uses the same interface for each model. Each adapter has two responsibilities.

| Operation | Contract |
| --- | --- |
| Describe model | Report the model identifier, context limit, output limit, and support for streaming and tool calls. Use provider metadata where available. Accept explicit limits from user configuration when metadata is missing. |
| Start model round | Accept the model settings, ordered messages, tool definitions, and a cancellation signal. Return text updates and a terminal event. A terminal event reports a complete response, an incomplete response, or a provider error. |

A complete response contains assistant text, ordered tool calls, a stop reason, and usage when available. Each tool call has a stable ID, a name, and structured arguments. The adapter buffers tool argument fragments and reports complete calls only. A tool result refers to the same stable ID. Preserve provider replay data as opaque records tied to the selected adapter and model.

Each adapter owns transport, authentication, and message translation. It maps service failures to shared error categories such as authentication, rate limit, network, context limit, unsupported model, or protocol error. The agent owns retry decisions. Provider adapters do not execute workspace tools.

### Adapter decisions

**Ollama.** Use native `POST /api/chat` on a loopback server. Read its streamed JSON records and assemble the assistant message. Map calls by their order and assign Pilot IDs where the API supplies no call ID. Send ordered tool messages with their tool names. The local API needs no credential. Select a local model tag. The operator controls whether the Ollama server can send data to the cloud. Pilot restricts its connection to loopback, and some models can still use Ollama cloud inference through that server. [Ollama chat API](https://docs.ollama.com/api/chat) · [Ollama tool calling](https://docs.ollama.com/capabilities/tool-calling) · [Ollama authentication](https://docs.ollama.com/api/authentication)

**OpenAI Codex.** For this proposal, Codex means a Codex model that supports tools through the OpenAI Responses API. Use `OPENAI_API_KEY` for the proposed API-key mode. Convert calls to Pilot's format and send results as `function_call_output` items with the original `call_id`. Set `store` to `false` and send required history with each request. Retain encrypted reasoning items when the selected model requires them for continuation. Pilot controls local tools. [OpenAI API authentication](https://developers.openai.com/api/reference/overview) · [OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling) · [Responses API reference](https://developers.openai.com/api/reference/resources/responses/methods/create)

**Anthropic Claude.** Use the Anthropic Messages API with `ANTHROPIC_API_KEY`. Map streamed `tool_use` blocks to Pilot calls. Return the matching `tool_result` blocks in the next user message, before any other content in that message. Preserve the assistant blocks necessary for continuation. Use client tools only. [Claude authentication](https://platform.claude.com/docs/en/manage-claude/authentication) · [Claude streaming](https://platform.claude.com/docs/en/build-with-claude/streaming) · [Claude tool results](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls)

### Profiles and model selection

A profile names a provider, an exact model ID, and supported model options. Require the user to select a profile or set a default in user configuration. Validate the model's tool support and selected settings before starting a coding turn. Report unsupported models or options. Keep the selected provider and model fixed for the session. Provider failures do not change that selection.

Read cloud API keys from the process environment. Use each key only for its provider's official endpoint. Keep secrets out of prompts, command arguments, configuration files, logs, and tool environments. The default Ollama endpoint is `http://127.0.0.1:11434`. The proposed Ollama profile accepts loopback addresses only.

## 6. Security, sandboxing, and permissions

Treat model responses, workspace content, and tool output as untrusted input. The host policy and sandbox control all workspace access and process execution.

| Operation | Proposed default |
| --- | --- |
| List, search, or read permitted workspace files | Allow within scope. |
| Apply a patch to permitted workspace files | Ask for approval. Show the paths and proposed changes. |
| Run a command | Ask for approval. Show the executable, arguments, working directory, and sandbox scope. |
| Read or write outside the permitted scope | Deny. |
| Use the network from a tool process | Deny. Provider API requests use a separate host network path. |

The **permission policy** decides whether to allow, ask, or deny. An approval applies to one displayed operation. A policy denial takes precedence over an approval. In non-interactive mode, an operation that requires approval is denied. The proposed read-only mode denies writes and command execution.

The **sandbox** enforces the approved scope. Restrict file operations to the workspace and enforce exclusions for secrets, Pilot state, and repository metadata such as `.git`. Resolve paths and enforce containment at access time. Prevent link traversal and path replacement from bypassing the boundary.

Run commands in an OS-enforced sandbox. Permit workspace access within policy, a private writable scratch directory, and read access to the runtime files required by the command. Deny other file access and tool network access. Start with a small allowlist of environment variables. Apply time and output limits to the complete process tree. Disable command execution when Pilot cannot enforce the required sandbox. Disable any file tool for which Pilot cannot enforce its file boundary.

Show which cloud provider will receive the prompt and selected context. Treat the user's cloud profile selection as consent to send that context. Apply exclusions before collecting context. Remove known secrets from tool output before display, storage, or model use. Keep session files private to the local user. Escape terminal control characters in untrusted output. Record permission decisions and action status in saved sessions. Keep credentials and raw provider traffic out of diagnostic logs.

## 7. CLI and configuration

| Command | Behavior |
| --- | --- |
| `pilot` | Start an interactive session. |
| `pilot run "<prompt>"` | Run one prompt without approval prompts and exit. Accept the prompt as an argument or on standard input. |
| `pilot resume <session-id>` | Resume a saved session in its recorded workspace. |
| `pilot sessions` | List saved session IDs, workspaces, and last turn status. |
| `pilot config show` | Show effective settings and their sources. Suppress secret values. |
| `pilot doctor` | Check configuration, credential presence, provider reachability, and sandbox capabilities. Send no workspace content. |

Use `--workspace` to select the root and `--profile` to select a profile for a new session. Use `--read-only` to narrow permissions. Use `--no-save` for an in-memory session that cannot be resumed. Under the default policy, `pilot run` can inspect files. The policy denies patches and commands because they require approval. With `--json`, a one-shot run writes events to standard output and diagnostics to standard error. Return zero for a completed turn, a nonzero status for a failed or incomplete turn, and 130 for an interrupt. A handled tool denial can still lead to a completed turn.

Use TOML in the OS user configuration directory. Set `default_profile` and define named profiles under `profiles`. A profile has `provider` (`ollama`, `codex`, or `claude`), `model`, and optional supported settings such as `context_tokens` and `max_output_tokens`. Other settings cover turn limits, file exclusions, and local session storage. A workspace can supply `.pilot/config.toml` to add exclusions or reduce limits.

For ordinary settings, use CLI options first, then user configuration, then built-in defaults. Apply workspace restrictions after that resolution. Security restrictions combine to give the narrower scope. Workspace configuration cannot select a cloud profile, change provider endpoints, or grant access. Reject unknown keys and invalid values so that configuration errors are visible.

## Open questions

| Question | Proposed assumption and effect |
| --- | --- |
| Does OpenAI Codex support require ChatGPT plan sign-in? | Use an API key for the proposed design. If plan sign-in is required, use OpenAI's documented authorization flow and establish token storage and refresh rules. The shared model interface stays the same. [Sign in with ChatGPT inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) |
| Which operating systems must support sandboxed commands? | Enable commands only where Pilot can enforce the required limits. The supported operating systems determine the sandbox backends and runtime access rules. |
| Must approved commands have network access, for example to install dependencies? | Deny tool network access by default. If it is required, define the network scope that the user can approve and that the sandbox can enforce. |
| Must a user be able to change models within a saved session? | Use one provider and model per session. A model change would require rules for transferring shared history and handling provider-specific replay data. |
| How long does Pilot keep saved sessions? | Store sessions locally. Define retention, user deletion, and any default expiration before those behaviors become part of the CLI contract. |
