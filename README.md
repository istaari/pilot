# pilot

A modular agentic engineering toolkit built in TypeScript, featuring a reusable agent runtime, multi-agent orchestration engine, and CLI-first AI coding agent.

## Workspace setup

Install the specified version of Bun. [Bun version](package.json)

Run this command from the repository root to install dependencies and link the workspace packages.

```sh
bun install --frozen-lockfile
```

## Development checks

Run the formatting, lint, type, and test checks from the repository root.

```sh
bun run check
```

Use `bun run format` to format source and configuration files.

Pull requests run the same checks on Linux with the Bun version from `package.json` and a frozen lockfile. ESLint checks workspace imports against the [package dependency diagram](docs/architecture.md#5-building-block-view). Use a package's public entry point when you import it from another workspace.
