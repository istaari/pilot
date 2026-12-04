# Pilot implementation plan

## Goal and scope

Build a local coding agent that can inspect a repository, make approved changes, and resume work. In multi-agent mode, a developer can give Pilot one prompt and review the combined changes from several workers.

- Use a Bun workspace. Keep the agent runtime and orchestrator reusable through injected interfaces.
- Support interactive and one-shot runs with the Ollama and OpenAI Codex adapters.
- Run approved commands with the native shell on macOS, Linux, and Windows. Isolate each worker in its own Git worktree. [Pilot architecture](../architecture.md)

## How it works

Start `pilot --multi` and enter this example prompt.

> Add a search box to the product list. Show a message on the dashboard when it has no data. Run `bun test` after both changes are combined.

| Step | What happens | Build with |
| --- | --- | --- |
| Send the prompt | Pilot loads your settings, sends the prompt to the model, and streams the result to the terminal. | [Tasks 4–8](#run-an-agent-turn), [9–12](#connect-model-providers), and [29–32](#build-the-cli-and-terminal-ui) |
| Assign workers | The main agent uses `run_task_graph` to assign the search box to one worker and the dashboard message to another. The test task waits for both changes. | [Tasks 36–40](#schedule-a-task-graph), [41–42](#isolate-and-integrate-git-changes), and [46–48](#delegate-work-from-one-prompt) |
| Review actions | Pilot shows proposed edits and commands for approval, then runs approved commands in the sandbox. | [Tasks 17–20](#inspect-and-edit-workspace-files), [21–28](#run-native-commands-in-a-sandbox), and [31](#build-the-cli-and-terminal-ui) |
| Combine and verify | Pilot integrates the approved changes one branch at a time, then starts the test worker on the combined code. | [Tasks 43–44](#isolate-and-integrate-git-changes) and [49](#delegate-work-from-one-prompt) |
| Resume or recover | Pilot restores the conversation and last model, reports interrupted work, and cleans up eligible resources after seven days of inactivity. | [Tasks 13–16](#save-sessions-and-load-settings), [33 and 35](#build-the-cli-and-terminal-ui), [45](#isolate-and-integrate-git-changes), and [50–52](#clean-up-expired-sessions) |

## Implementation phases

Each task has a number, a list of prerequisites, and a verification step. Start a task when its listed prerequisites pass. Tasks that have no dependencies can start immediately.

### Phase 1 — Workspace foundation

**Done when** A clean install links the workspace packages and `bun run check` passes.

#### Set up the workspace

- [x] **Task 1** Declare the Bun workspaces and pin Bun and the dependencies.
  - **Depends on** None.
  - **Verify** that a clean install creates links between the packages.

- [x] **Task 2** Configure strict TypeScript and explicit package exports.
  - **Depends on** Task 1.
  - **Verify** that a workspace can import each public entry point and pass type checking.

- [x] **Task 3** Configure Prettier, type-aware ESLint, and Bun tests.
  - **Depends on** Task 2.
  - **Verify** that `bun run check` runs formatting, lint, type checking, and tests.

### Phase 2 — Agent and provider contracts

**Done when** A fake provider streams a reply and receives a tool result. Both adapters pass their protocol tests, and the session store can reopen a saved turn.

#### Run an agent turn

The runtime selects relevant conversation history and tool definitions. It waits for a complete tool call and sends its result back with the same call ID. Time, output, and retry limits bound the turn. Both CLI modes use the same runtime events.

- [x] **Task 4** Define the runtime interfaces and stream one turn with a fake provider.
  - **Depends on** Task 3.
  - **Verify** that text and the final status reach the host.

- [x] **Task 5** Register tool schemas and execute complete tool calls in response order.
  - **Depends on** Task 4.
  - **Verify** that invalid arguments and partial tool calls produce no effects.

- [x] **Task 6** Check permissions and record tool starts and results.
  - **Depends on** Task 5.
  - **Verify** that denial or a failed start record prevents execution.

- [x] **Task 7** Bound the prompt context.
  - **Depends on** Task 5.
  - **Verify** that old history can be dropped while the current input and pending tool exchanges fit.

- [x] **Task 8** Handle turn limits, cancellation, and retries.
  - **Depends on** Task 5.
  - **Verify** that cancellation stops new calls and retries stop after response text appears.

#### Connect model providers

- [x] **Task 9** Implement the Ollama stream adapter.
  - **Depends on** Task 5.
  - **Verify** a local fixture that emits text, requests a tool, and receives its result.

- [x] **Task 10** Implement the Codex Responses adapter.
  - **Depends on** Task 5.
  - **Verify** that a tool result uses the call ID from the streamed response.

- [x] **Task 11** Configure Codex endpoint authentication.
  - **Depends on** Task 10.
  - **Verify** `OPENAI_API_KEY` at the official endpoint and `api_key_env` at a custom endpoint. Exercise rejected cross-origin redirects and non-loopback HTTP connections.

- [x] **Task 12** Normalize provider errors.
  - **Depends on** Tasks 9 and 10.
  - **Verify** that both adapters classify rate limits, malformed streams, and interrupted responses.

#### Save sessions and load settings

- [ ] **Task 13** Append and read versioned session records through one writer.
  - **Depends on** Task 6.
  - **Verify** recovery from an interrupted append and rejection of a second writer.

- [ ] **Task 14** Load and validate user configuration, CLI options, and workspace restrictions.
  - **Depends on** Task 4.
  - **Verify** that workspace settings can narrow the file scope.

- [ ] **Task 15** Restore the workspace, provider, endpoint, and last model when resuming.
  - **Depends on** Tasks 13 and 14.
  - **Verify** that a changed file scope prevents resume and that interrupted actions are reported.

- [ ] **Task 16** Use the in-memory store with `--no-save`.
  - **Depends on** Task 4.
  - **Verify** that the turn works without a saved transcript.

### Phase 3 — Single-agent coding and native commands

**Done when** The CLI can start, cancel, and resume a turn. One-shot mode produces valid JSON Lines, and each native sandbox passes its capability checks.

#### Inspect and edit workspace files

- [ ] **Task 17** Resolve the workspace root and enforce file exclusions.
  - **Depends on** Task 14.
  - **Verify** containment for relative paths, links, and excluded files.

- [ ] **Task 18** Add bounded file reads, directory listing, and search.
  - **Depends on** Tasks 5 and 17.
  - **Verify** that all three use the same file scope.

- [ ] **Task 19** Read permitted repository guidance into the agent context.
  - **Depends on** Tasks 7 and 18.
  - **Verify** that an excluded guidance file is omitted.

- [ ] **Task 20** Apply patches with approval and expected-file checks.
  - **Depends on** Tasks 6 and 17.
  - **Verify** an accepted patch, a denial, and a conflict with a later edit.

#### Run native commands in a sandbox

Show the exact command and working directory for approval. Run it against a private copy of permitted files with writable scratch space. Keep credentials, Git metadata, and other worktrees outside its file scope. Import allowed regular-file changes only after successful execution and after checking the expected worktree contents.

Use the native shell for pipes, redirection, and scripts. Launch it without user startup profiles where supported.

| Host | Shell | Sandbox |
| --- | --- | --- |
| macOS | `/bin/zsh` | Seatbelt through `sandbox-exec`. A supervisor holds the workspace lock until it can account for the command and its children. [Seatbelt reference](https://github.com/anthropics/sandbox-runtime/blob/main/README.md) |
| Linux | `/bin/sh` | Bubblewrap isolates files, processes, and network access. It stops the sandbox when the launcher dies. [Bubblewrap documentation](https://github.com/containers/bubblewrap/blob/main/bwrap.xml) |
| Windows | `powershell.exe` | A Win32 launcher starts the command in a less privileged AppContainer. A Job Object stops the command and its children when the job closes. [AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/implementing-an-appcontainer) · [Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects) |

Commands start offline. An approved online command uses a per-command HTTP or HTTPS proxy on macOS and Linux. Windows grants internet access to that AppContainer. Access ends on exit, timeout, cancellation, or host loss. `pilot doctor` reports capability checks. Pilot disables command execution when the required checks fail.

- [ ] **Task 21** Define the sandbox request and prepare native command arguments.
  - **Depends on** Tasks 6 and 17.
  - **Verify** that approval shows the command and working directory and that an unavailable backend blocks execution.

- [ ] **Task 22** Copy permitted files into the command workspace and import approved changes.
  - **Depends on** Task 21.
  - **Verify** that excluded files stay outside the copy and that concurrent edits block import.

- [ ] **Task 23** Launch an offline macOS command with Seatbelt.
  - **Depends on** Task 22.
  - **Verify** file containment and process cleanup after cancellation and host loss.

- [ ] **Task 24** Launch an offline Linux command with Bubblewrap.
  - **Depends on** Task 22.
  - **Verify** file and network isolation and process cleanup after host loss.

- [ ] **Task 25** Launch an offline Windows command with AppContainer and a Job Object.
  - **Depends on** Task 22.
  - **Verify** file isolation and process cleanup after host loss.

- [ ] **Task 26** Route approved commands through a per-command proxy on macOS and Linux.
  - **Depends on** Tasks 23 and 24.
  - **Verify** that a denial keeps access off and cancellation closes the proxy.

- [ ] **Task 27** Grant approved Windows commands internet access through AppContainer.
  - **Depends on** Task 25.
  - **Verify** that a denial keeps access off and closing the job ends access.

- [ ] **Task 28** Probe sandbox capabilities at startup.
  - **Depends on** Tasks 26 and 27.
  - **Verify** that a failed check disables the affected capability.

#### Build the CLI and terminal UI

- [ ] **Task 29** Parse commands and workspace, profile, read-only, and in-memory flags.
  - **Depends on** Tasks 14 and 16.
  - **Verify** that the CLI passes the selected settings to the host.

- [ ] **Task 30** Build the interactive prompt and streamed transcript.
  - **Depends on** Tasks 4 and 29.
  - **Verify** that users can enter multiline input and see turn progress.

- [ ] **Task 31** Present approvals and handle Ctrl+C.
  - **Depends on** Tasks 8, 21, and 30.
  - **Verify** that the UI prompts for one operation at a time and returns to the prompt after cancellation.

- [ ] **Task 32** Implement one-shot input, JSON Lines, and exit codes.
  - **Depends on** Tasks 8 and 29.
  - **Verify** that commands can read a prompt from standard input and emit valid JSON Lines.

- [ ] **Task 33** Add session listing and resume commands.
  - **Depends on** Tasks 15 and 30.
  - **Verify** that users can find and reopen saved sessions.

- [ ] **Task 34** Add configuration display and doctor commands.
  - **Depends on** Tasks 11, 28, and 29.
  - **Verify** that diagnostics report unsupported capabilities and omit keys.

- [ ] **Task 35** Add `/model` between turns at the same endpoint.
  - **Depends on** Tasks 7, 11, and 33.
  - **Verify** that a switch keeps ordinary history and starts a new provider request chain.

### Phase 4 — Parallel work and integration

**Done when** One prompt starts two independent edit workers in separate worktrees. A dependent test worker starts from the combined approved changes.

#### Schedule a task graph

The orchestrator calls an injected task runner. It starts ready tasks up to the configured worker limit, which defaults to two. Each attempt has its own session, worktree, and branch. [Pilot orchestration diagrams](../adr/0001-orchestration.md#decision)

- [ ] **Task 36** Validate task IDs and prerequisites.
  - **Depends on** Task 3.
  - **Verify** that missing tasks and dependency cycles prevent dispatch.

- [ ] **Task 37** Start ready tasks through an injected runner and pass prerequisite results.
  - **Depends on** Task 36.
  - **Verify** the worker limit and that dependent tasks wait for their inputs.

- [ ] **Task 38** Handle failed prerequisites.
  - **Depends on** Task 37.
  - **Verify** that failure blocks dependent tasks while independent tasks can finish.

- [ ] **Task 39** Handle retry and cancellation.
  - **Depends on** Task 38.
  - **Verify** that an unsafe retry is refused and cancellation stops new dispatch.

- [ ] **Task 40** Record graph state and worker outcomes.
  - **Depends on** Task 37.
  - **Verify** that a failed record prevents dependent dispatch.

#### Isolate and integrate Git changes

Start workers from a snapshot of permitted saved edits and nonignored new files. Preserve the original checkout and index. Use fixed Git arguments and sanitized settings with hooks, external helpers, and network access disabled.

Prepare a merge candidate with `git merge-tree --write-tree` and verify a read-only copy. Use `git update-ref` to publish the verified commit only if the integration branch still points to the approved head. Keep the worker branch for review when a merge conflicts or verification fails. [Merge candidates](https://git-scm.com/docs/git-merge-tree) · [Conditional ref updates](https://git-scm.com/docs/git-update-ref)

Record starts before tools and Git operations that change state. If the result is missing after a crash, check the worktree and refs and report any uncertain effects.

- [ ] **Task 41** Capture permitted saved edits in an integration worktree.
  - **Depends on** Task 17.
  - **Verify** that the original checkout and index are unchanged.

- [ ] **Task 42** Create a branch and worktree per worker attempt.
  - **Depends on** Task 41.
  - **Verify** that two workers can edit independently from the recorded base.

- [ ] **Task 43** Prepare one merge candidate at a time and request approval for the exact changes and target head.
  - **Depends on** Tasks 6 and 42.
  - **Verify** that denial and a merge conflict preserve the accepted head.

- [ ] **Task 44** Verify the candidate and update the integration ref only if the approved head still matches.
  - **Depends on** Tasks 28 and 43.
  - **Verify** that a failed check preserves the branch for review.

- [ ] **Task 45** Record starts and results for Git changes. Reconcile interrupted integration on resume.
  - **Depends on** Tasks 13 and 44.
  - **Verify** that a failed start record prevents a ref change and that recovery waits for the user to restart unfinished work.

#### Delegate work from one prompt

- [ ] **Task 46** Give the main agent instructions and the `run_task_graph` tool to create tasks and prerequisites from one prompt.
  - **Depends on** Tasks 11, 12, 19, and 36.
  - **Verify** that the host accepts a valid graph from a fake provider.

- [ ] **Task 47** Wire `--multi` and `--max-parallel` to the orchestrator and worktree runner.
  - **Depends on** Tasks 29, 39, 40, 45, and 46.
  - **Verify** that the limit controls active workers.

- [ ] **Task 48** Show worker status and integration results in the terminal UI and JSON output.
  - **Depends on** Tasks 31, 32, and 47.
  - **Verify** that one-shot runs deny actions that need approval.

- [ ] **Task 49** Exercise the full prompt-to-worker flow.
  - **Depends on** Tasks 20 and 48.
  - **Verify** two parallel edits and a dependent test worker that sees both approved changes.

### Phase 5 — Cleanup and acceptance

**Done when** The seven-day cleanup cases pass, and each platform has recorded results for the [acceptance checks](#acceptance-checks).

#### Clean up expired sessions

- [ ] **Task 50** Record resource ownership before creation and track session activity.
  - **Depends on** Tasks 13 and 42.
  - **Verify** that cleanup metadata exists for managed worktrees in `--no-save` mode.

- [ ] **Task 51** Find expired sessions at startup.
  - **Depends on** Task 50.
  - **Verify** the seven-day cutoff with a controlled clock.

- [ ] **Task 52** Remove expired state and eligible Git resources under the same locks used for resume.
  - **Depends on** Tasks 45 and 51.
  - **Verify** that changed branch tips or worktree files prevent removal and that active or uncertain resources are reported.

#### Verify the release and document setup

- [ ] **Task 53** Run the macOS acceptance suite.
  - **Depends on** Tasks 34, 35, 49, and 52.
  - **Record** the supported native command capabilities.

- [ ] **Task 54** Run the Linux acceptance suite.
  - **Depends on** Tasks 34, 35, 49, and 52.
  - **Record** the supported native command capabilities.

- [ ] **Task 55** Run the Windows acceptance suite.
  - **Depends on** Tasks 34, 35, 49, and 52.
  - **Record** the supported native command capabilities.

- [ ] **Task 56** Document provider and sandbox setup, approvals, and the integration branch handoff.
  - **Depends on** Tasks 53, 54, and 55.
  - **Verify** that the guide and `pilot doctor` describe the capabilities that passed on each platform.

## Acceptance checks

Run `bun run check` on macOS, Linux, and Windows. Record the result for each criterion below when its verification passes.

| ID | Acceptance criterion | Verified by | Status |
| --- | --- | --- | --- |
| AC-001 | The runtime and orchestrator work independently. | Task 4 with a fake provider and Tasks 36–40 with a fake task runner. | Pending |
| AC-002 | Ollama and Codex each complete a streamed turn with a tool call. Codex also supports a compatible custom endpoint and key. | Tasks 9–12 and smoke tests with test data on a local Ollama server and a configured Codex endpoint. Supply the Codex key through its environment variable. | Pending |
| AC-003 | The terminal UI streams output and handles approvals, cancellation, model changes, and resume. One-shot mode produces machine-readable output. | Tasks 29–35 and a single-agent end-to-end test with a fake provider. | Pending |
| AC-004 | Native shell commands obey file, network, and process limits on all three operating systems. Pilot rejects commands whose scope the sandbox cannot enforce. | Tasks 23–28 and 53–55. Exercise timeout, cancellation, and host loss on each OS. | Pending |
| AC-005 | One prompt creates worker tasks with dependencies. Independent workers edit in parallel. Dependent workers see the integrated changes. | Task 49 with a fake provider and temporary Git repositories. Run one multi-agent smoke test with a supported model to verify it creates tasks from a single prompt. | Pending |
| AC-006 | After a crash, Pilot reports uncertain operations and waits for the user to restart unfinished work. Seven-day cleanup removes eligible resources. | Task 45 for interrupted integration and Tasks 50–52 for ownership and expiration. | Pending |

## Definition of done

All task checks and acceptance checks pass. The architecture and setup guide match the behavior verified on all three operating systems.
