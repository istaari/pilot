import { test } from "bun:test";

test("imports all public workspace entry points", async () => {
  await Promise.all([
    import("@pilot/cli"),
    import("@pilot/agent-runtime"),
    import("@pilot/coding-agent"),
    import("@pilot/orchestrator"),
    import("@pilot/providers"),
  ]);
});
