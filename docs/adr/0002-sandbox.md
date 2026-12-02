# ADR 0002. Use native sandbox backends

## Status

Proposed design. Verify each backend on its target operating system.

## Context

Pilot runs approved commands on macOS, Linux, and Windows. A command needs access to its project files, required tools, and scratch space. The OS must enforce the file scope, the network scope, and the command lifetime.

## Decision

Use one sandbox interface with a native backend for each operating system. Pass the approved executable, arguments, working directory, and limits through this interface. Use the native shell when a command requires shell syntax.

| OS | Shell | Sandbox backend |
| --- | --- | --- |
| macOS | `/bin/zsh` | Use Seatbelt through `sandbox-exec`. A supervisor holds the workspace lock until it can account for the process tree. |
| Linux | `/bin/sh` | Use Bubblewrap to isolate files, processes, and the network. Stop the sandbox when the launcher exits. [Bubblewrap manual](https://github.com/containers/bubblewrap/blob/main/bwrap.xml) |
| Windows | `powershell.exe` | Start the command in a less privileged AppContainer. Assign it to a Job Object before it runs. Close the job to stop the process tree. [AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/implementing-an-appcontainer) · [Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects) |

Run the command against a private copy of the permitted files with writable scratch space. After success, check for worktree conflicts before importing permitted file changes. Keep credentials, Git metadata, and other worktrees outside the command's file scope.

Start commands offline. Ask before enabling network access for an invocation. On macOS and Linux, route approved access through a per-command proxy. On Windows, apply the approved network capability to the AppContainer. End access on exit, timeout, cancellation, or host loss.

## Consequences

- Pilot can use the tools available on each host.
- Each backend needs its own file, network, and process tests.
- Apple marks `sandbox-exec` as deprecated. Check availability and behavior on each supported macOS version.
- Use `pilot doctor` to report capabilities. Disable commands when the backend cannot enforce the required limits.

## References

- [Approved command flow](../architecture.md#2-approved-command)
- [Security and permissions](../architecture.md#security-and-permissions)
- [Platform implementation tasks](../plan/pilot-implementation.md#run-native-commands-in-a-sandbox)
