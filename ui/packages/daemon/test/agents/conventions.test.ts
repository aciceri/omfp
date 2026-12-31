// The system prompt and workspace checks (AGT-041, AGT-342, AGT-485) through the
// real daemon and hosts with the scripted model of `faux-tools.ts`.

import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Agents, agents, answer, callRaw, callTool, newThread, prompt } from "./support.ts";

const running: Agents[] = [];

afterEach(async () => {
  for (const a of running.splice(0)) await a.cleanup();
});

const INIT = `import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context) {
  ctx.agents.context({
    agentsFiles: ["../app/AGENTS.md", "../lib/CLAUDE.md"],
    prompt: "PROMPT-MARK: run the tests with just test.",
  });
}
`;

// spec: AGT-340, AGT-507, AGT-409, AGT-526
test("the system prompt carries the omfp conventions, the init file's prompt and the listed AGENTS.md files", async () => {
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
  // The tools the model gets: omfp_call names the methods agents use most; the old one-method tools are gone.
  expect(system).toContain('"name":"omfp_call"');
  expect(system).toContain('"name":"palette_list"');
  expect(system).toContain('"name":"palette_edit"');
  for (const name of ["overlay_inspect", "overlay_preview", "overlay_edit"])
    expect(system).toContain(`"name":"${name}"`);
  expect(system).toContain("palette_list then palette_edit");
  expect(system).toContain("agents.notify { title, body }");
  expect(system).toContain("Use this tool for protocol calls from a thread.");
  expect(system).toContain("call it through `codemode` when available");
  expect(system).toContain("Use the `omfp call` CLI for shell scripts or to connect to another daemon.");
  expect(system).toContain("omfp://protocol/methods");
  for (const gone of ["omfp_notify", "omfp_ui_mount", "omfp_windows", "set_thread_title", "job_output"]) {
    expect(system).not.toContain(`"name":"${gone}"`);
  }
});

// spec: AGT-509
test("the core asks for consent to lasting widgets, not cards or job progress", async () => {
  const a = await agents();
  running.push(a);
  const thread = await newThread(a);
  const system = await answer(a, thread, "system: ", await prompt(a, thread, "system prompt"));
  const widgets = systemMessages(system)[0]?.sections?.omfp;
  expect(widgets).toContain("For a lasting widget (a mount or view)");
  expect(widgets).toContain("only after the user agrees");
  expect(widgets).toContain("does not apply to a moment's card or job progress");
  expect(widgets).not.toContain("# Long tasks");
});

/** The system messages the model was given, from its `system: ` answer (one JSON message per line). */
function systemMessages(text: string): { sections?: Record<string, string | null> }[] {
  return text
    .slice("system: ".length)
    .split("\n")
    .map((line) => JSON.parse(line) as { sections?: Record<string, string | null> });
}

// spec: AGT-507
test("by default only the workspace's AGENTS.md loads, and the agent is told to read its folders' own", async () => {
  const a = await agents({
    "AGENTS.md": "WORKSPACE-RULES: for every thread.",
    "repo/AGENTS.md": "REPO-RULES: read when working there.",
    "lib/CLAUDE.md": "LIB-RULES: read when working there.",
  });
  running.push(a);
  const thread = await newThread(a);
  const system = await answer(a, thread, "system: ", await prompt(a, thread, "system prompt"));
  expect(system).toContain("WORKSPACE-RULES: for every thread.");
  expect(system).not.toContain("REPO-RULES");
  expect(system).not.toContain("LIB-RULES");
  expect(system).toContain("Before working in a repository or folder of the workspace, read its `AGENTS.md`");
});

// spec: AGT-507
test("two listed files with the same content load once", async () => {
  const a = await agents({
    ".omfp/init.ts": `import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context) {
  ctx.agents.context({ agentsFiles: ["../docs/AGENTS.md", "../site/AGENTS.md"] });
}
`,
    "docs/AGENTS.md": "SHARED-RULES: written twice.",
    "site/AGENTS.md": "SHARED-RULES: written twice.",
  });
  running.push(a);
  const thread = await newThread(a);
  const system = await answer(a, thread, "system: ", await prompt(a, thread, "system prompt"));
  expect(system.split("SHARED-RULES").length - 1).toBe(1);
});

// spec: AGT-508
test("a section changed since an earlier system message reaches the model folded into one leading system message", async () => {
  const a = await agents({
    ".omfp/init.ts": `import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context) {
  ctx.agents.context({ agentsFiles: ["../rules/AGENTS.md"] });
}
`,
    "rules/AGENTS.md": "FIRST-RULES: as the thread started.",
  });
  running.push(a);
  const thread = await newThread(a);
  const first = await answer(a, thread, "system: ", await prompt(a, thread, "system prompt"));
  expect(systemMessages(first)[0]?.sections?.project_context).toContain("FIRST-RULES");
  // A new version of the file changes pi's `project_context` section: pi appends a system message carrying it.
  writeFileSync(join(a.folder, "rules/AGENTS.md"), "SECOND-RULES: edited since.");
  const second = systemMessages(await answer(a, thread, "system: ", await prompt(a, thread, "system prompt")));
  // The superseded copy is gone from the request; the leading message holds the current text.
  expect(second.some((message) => JSON.stringify(message).includes("FIRST-RULES"))).toBe(false);
  expect(second[0]?.sections?.project_context).toContain("SECOND-RULES: edited since.");
  expect(second.filter((message) => message.sections?.project_context !== undefined)).toHaveLength(1);
});

// A check starts the TypeScript compiler and a disposable workspace host. Allow time for the
// model to report both results, then for the test to finish even if the answer times out.
const CHECK_MS = 20_000;

// spec: AGT-342, AGT-041
test("workspaces.check reports type and init errors without changing the live host", async () => {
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
  // Without `workspaceId`: the calling thread's workspace.
  const result = await callTool(a, thread, "omfp_call", { method: "workspaces.check" }, CHECK_MS);
  expect(result.isError).toBe(false);
  const { text } = JSON.parse(result.text) as { text: string };
  expect(text).toContain("## Type-check");
  expect(text).toMatch(/\.omfp\/init\.ts\(4,9\): error TS2322/);
  expect(text).toContain("## Dry run");
  expect(text).toContain("FAILED");
  expect(text).toContain("boom at apply");
  expect(text).toContain("## Widgets");
}, 30_000);

// spec: AGT-485
test("workspaces.check type-checks declared and live widgets and window modules", async () => {
  const a = await agents({
    ".omfp/init.ts": `import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context) {
  ctx.widgets.define("good", "./widgets/good/index.tsx");
  ctx.widgets.define("bad", "./widgets/bad/index.tsx");
  ctx.window.load("./window/index.ts");
}
`,
    // Uses the sdk, the kit and react as their declarations say: no error.
    ".omfp/widgets/good/index.tsx": `import { useStored } from "omfp/sdk";
import { Button } from "omfp/kit";
import { useState } from "react";
import { label } from "./label.ts";

export default function Good() {
  const [count, setCount] = useStored("count", 0);
  const [step] = useState(1);
  return <Button onPress={() => setCount(count + step)}>{label(count)}</Button>;
}
`,
    ".omfp/widgets/good/label.ts": "export const label = (count: number): string => 'clicked ' + count;\n",
    // A wrong type in the entry, a wrong prop of a kit component and an error in a file of its folder.
    ".omfp/widgets/bad/index.tsx": `import { useStored } from "omfp/sdk";
import { Button } from "omfp/kit";
import { twice } from "./helper.ts";

export default function Bad() {
  const [count] = useStored("count", 0);
  const text: string = count;
  return <Button onPress={() => twice("two")} noSuchProp>{text}</Button>;
}
`,
    ".omfp/widgets/bad/helper.ts": "export function twice(value: number): number {\n  return value.toUpperCase();\n}\n",
    ".omfp/window/index.ts": `import type { InitApi } from "omfp/sdk";

export default function load(init: InitApi) {
  const id: number = "window";
  return [init, id];
}
`,
  });
  running.push(a);
  // A live widget mounted from code, never written in the workspace.
  await callRaw(a, "views.mount", {
    workspaceId: a.workspaceId,
    id: "livecode",
    code: 'export default function Live() {\n  const n: number = "live";\n  return <p>{n}</p>;\n}\n',
  });
  const { text } = (await callRaw(a, "workspaces.check", { workspaceId: a.workspaceId })) as { text: string };
  const typecheck = text.slice(text.indexOf("## Type-check"), text.indexOf("## Dry run"));
  expect(typecheck).toMatch(/\.omfp\/widgets\/bad\/index\.tsx\(7,9\): error TS2322/);
  expect(typecheck).toMatch(/\.omfp\/widgets\/bad\/index\.tsx\(8,\d+\): error TS2345/);
  expect(typecheck).toMatch(/\.omfp\/widgets\/bad\/index\.tsx\(8,\d+\): error TS2322.*noSuchProp/);
  expect(typecheck).toMatch(/\.omfp\/widgets\/bad\/helper\.ts\(2,16\): error TS2339/);
  expect(typecheck).toMatch(/\.omfp\/window\/index\.ts\(4,9\): error TS2322/);
  // The rest of a message on the lines after it.
  expect(typecheck).toMatch(/noSuchProp.*\n {2}\S/);
  // Outside the workspace folder: its absolute path.
  expect(typecheck).toMatch(/^\/.*\/livecode\/index\.tsx\(2,9\): error TS2322/m);
  expect(typecheck).not.toContain("widgets/good/");
  // Only the workspace's files: none of omfp's own sources.
  expect(typecheck).not.toContain("packages/");
}, 30_000);
