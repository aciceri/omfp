// What a thread's agent is told about omfp (the system prompt the model receives) and the workspace check, through the
// real daemon and hosts with the scripted model of `faux-tools.ts`.

import { afterEach, expect, test } from "bun:test";
import { type Agents, agents, answer, callTool, newThread, prompt } from "./support.ts";

const running: Agents[] = [];

afterEach(async () => {
  for (const a of running.splice(0)) await a.cleanup();
});

const INIT = `import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context) {
  ctx.agents.context({ agentsFiles: "top-level", prompt: "PROMPT-MARK: run the tests with just test." });
}
`;

// spec: AGT-340, AGT-341
test("the system prompt carries the omfp conventions, the init file's prompt and each top-level folder's AGENTS.md", async () => {
  const a = await agents({
    ".omfp/init.ts": INIT,
    "app/AGENTS.md": "APP-RULES: never touch vendor/.",
    "lib/CLAUDE.md": "LIB-RULES: keep it small.",
  });
  running.push(a);
  const thread = await newThread(a);
  const before = await prompt(a, thread, "system prompt");
  const system = await answer(a, thread, "system: ", before);
  expect(system).toContain("# omfp workspace");
  expect(system).toContain(`(ID: ${a.workspaceId}), the folder ${a.folder}`);
  expect(system).toContain("# omfp widgets");
  expect(system).toContain(`your thread id is ${thread}`);
  expect(system).toContain("PROMPT-MARK: run the tests with just test.");
  expect(system).toContain("APP-RULES: never touch vendor/.");
  expect(system).toContain("LIB-RULES: keep it small.");
});

// spec: AGT-342
test("omfp_workspace_check reports a type error and a throw of the init file without touching the live host", async () => {
  const a = await agents({
    ".omfp/init.ts": `import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context) {
  const count: number = "three";
  ctx.methods.define("ok", () => count);
  throw new Error("boom at apply");
}
`,
  });
  running.push(a);
  const thread = await newThread(a);
  const result = await callTool(a, thread, "omfp_workspace_check", {});
  expect(result.isError).toBe(false);
  expect(result.text).toContain("## Type-check");
  expect(result.text).toMatch(/\.omfp\/init\.ts\(4,9\): error TS2322/);
  expect(result.text).toContain("## Dry run");
  expect(result.text).toContain("FAILED");
  expect(result.text).toContain("boom at apply");
  expect(result.text).toContain("## Widgets");
});
