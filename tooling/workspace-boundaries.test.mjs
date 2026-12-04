import { expect, test } from "bun:test";

import { ESLint } from "eslint";

const LINT = new ESLint();
const RULE = "pilot/workspace-boundaries";

test.each([
  [
    "packages/agent-runtime/src/index.ts",
    'export * from "@pilot/providers";',
    true,
  ],
  [
    "packages/orchestrator/src/index.ts",
    'export type * from "@pilot/agent-runtime";',
    true,
  ],
  [
    "packages/providers/src/index.ts",
    'export type * from "../../agent-runtime/src/index";',
    true,
  ],
  ["apps/cli/src/index.ts", 'import("@pilot/providers/src/http");', true],
  [
    "packages/coding-agent/src/index.ts",
    'require("@pilot/orchestrator");',
    true,
  ],
  ["packages/providers/src/index.ts", 'import "@pilot/agent-runtime";', true],
  [
    "packages/providers/src/index.ts",
    'export type * from "@pilot/agent-runtime";',
    false,
  ],
  [
    "packages/coding-agent/src/index.ts",
    'export * from "@pilot/agent-runtime";',
    false,
  ],
  ["apps/cli/src/index.ts", 'import("@pilot/providers");', false],
  ["packages/agent-runtime/src/index.ts", 'export * from "./tools";', false],
])("%s checks %s", async (filePath, source, forbidden) => {
  const [result] = await LINT.lintText(source, { filePath });
  expect(result.fatalErrorCount).toBe(0);
  expect(result.messages.filter(({ ruleId }) => ruleId === RULE)).toHaveLength(
    forbidden ? 1 : 0,
  );
});
