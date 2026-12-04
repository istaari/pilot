# Software Engineering Guidelines

Prioritize correctness, security, and accessibility. Keep the code clear and maintainable.

## Architecture and design documents

Write architecture documents, design documents, and implementation plans in **ASD-STE100 Simplified Technical English**.

### Software architecture

- Use arc42 to structure the architecture document. [arc42 template](https://arc42.org/overview/)
- Save the architecture document to `docs/ARCHITECTURE.md`.
- Select the C4 views that explain the design. Write the diagrams in Mermaid. [C4 diagram guide](https://c4model.com/diagrams)

### Technical Design Documents

Write a Technical Design Document (TDD) for each important, critical, or complex component or subsystem. Write the TDD before you implement the component.

- Create each TDD from the repository template. [SPEC.md](SPEC.md)
- Save each TDD to `docs/specs/<component-name>.md`.
- Describe the responsibility, the public contract, the data model, the key interactions, and the trade-offs the design accepts.
- Record the rejected alternatives and the open questions.
- Link each TDD to the Architecture Decision Records that justify its decisions.

### Architecture Decision Records

Write an Architecture Decision Record (ADR) for each significant architectural or technical decision about these components or subsystems.

- Create each ADR from the repository template. [ADR.md](ADR.md)
- Save each ADR to `docs/adr/<adr-name>.md`.
- State the context, the decision, and the consequences. [ADR overview](https://adr.github.io/)
- Give each ADR a status, such as proposed, accepted, or superseded. Keep a superseded ADR and link it to the ADR that replaces it.

### Implementation plans

Use a written plan in plan mode or when the work spans packages, changes a public contract, or migrates stored data. Write the plan before you make changes.

- Create each implementation plan from the repository template. [PLAN.md](PLAN.md)
- Save each plan to `docs/plan/<feature-name>.md`.
- Mark each task's checkbox (`- [x]`) as soon as its verification passes.

## Before changing code

- Read and understand the request, current behavior, callers, and relevant tests before editing.
- Read all applicable guidelines and documentation for the code being changed.
- Find existing implementations and utilities before adding new ones.
- Make the smallest cohesive change that satisfies the requirement.
- Clarify only ambiguity that affects behavior, contracts, security, or data. Do not invent requirements.
- For a broad refactor, identify the parts that cause problems. Refactor those parts in small steps.

## Avoid overengineering

- Add an abstraction, dependency, or configuration option only when it solves a current problem.
- Remove dead code, unused imports, and unnecessary indirection when safe.
- Keep functions and modules cohesive. Do not fragment simple logic across many files.
- Avoid god modules, hidden dependencies, circular imports, and changes that ripple into unrelated files.
- Preserve architectural boundaries and public contracts unless the task requires a change.
- Avoid premature caching, memoization, concurrency, or optimization without performance evidence.

## Code quality

- Use clear, consistent names. Prefer descriptive names over short abbreviations.
- Use straightforward control flow and early returns where they improve readability.
- Comments must explain **why** — constraints, non-obvious decisions, or surprising behavior. Do not describe what the code does.
- Follow the project's formatter and linter. Change their configuration only when the task requires it.
- Keep documentation accurate when behavior changes.

## Reliability and security

- Validate untrusted input at every trust boundary: HTTP, files, environment variables, CLI arguments, and third-party SDKs.
- Enforce authorization and data integrity at trust boundaries. Do not repeat these checks within trusted internal layers.
- Handle realistic errors explicitly. Do not swallow exceptions or use fallbacks that conceal bugs.
- Preserve essential retries, timeouts, cleanup, and failure behavior.
- Never expose credentials, tokens, private data, or sensitive payloads in code, tests, logs, or artifacts. Use fake or sanitized fixtures.
- Edit source files, not generated artifacts. Regenerate using the documented workflow.

## UI design

- Build clean, consistent, and usable interfaces. Use design-system components, readable typography, meaningful hierarchy, responsive layouts, and accessible interactions.
- Avoid unnecessary decoration: badges, dividers, ornamental fonts, opacity variations, and animations. Use these elements only when they clearly improve comprehension or usability.
- Preserve semantic markup, accessible names and labels, keyboard interactions, visible focus, adequate contrast, and responsive behavior.

## UI code

- Keep state as local as practical. Prefer derived values over duplicated or manually synchronized state.
- In frameworks with an effect API, use effects to synchronize with external systems. Handle user actions in event handlers.
- Avoid unnecessary global state, premature memoization, and components that only forward data without adding behavior.
- Reuse existing components and patterns. Keep dependencies explicit and respect feature boundaries.

## Testing

- Test observable behavior, not implementation details.
- Extend an existing relevant test before creating a new test suite.
- Add regression coverage for fixes and meaningful tests for new behavior. Cover important failure paths.
- Run targeted checks during development and before handoff. For a bug fix, run the regression test. For a documentation change, check affected links and diagrams.
- Verify accessibility for UI changes: semantic markup, accessible names and labels, keyboard interaction, visible focus, and adequate contrast.
- Run the project's full checks before committing. Use the documented formatting, lint, type-checking, and test commands that apply.
- Never claim a check passed if it did not run. Disclose failures and limitations.
- Review the final diff for unrelated changes, accidental API changes, security regressions, and unnecessary complexity.
- Do not weaken tests or disable safeguards to obtain a green result.

## Working agreement

- Review the working tree before you edit. Preserve unrelated changes when you edit, format, or stage files.
- Do not create commits, push branches, open pull requests, deploy, or run destructive operations unless explicitly requested.
- When you finish, report what changed, why, which checks ran, and any remaining uncertainty.

## Language guidelines

Language-specific rules, idioms, and toolchain setup live in separate files. Read the relevant file before working in that language.

- [Typescript](https://github.com/istaari/best-practices/blob/main/TYPESCRIPT.md)
