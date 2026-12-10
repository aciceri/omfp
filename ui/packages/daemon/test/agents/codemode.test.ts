// pi's `codemode` tool in a thread: offered unless the settings turn it off (the user's init file, a workspace's
// overriding it), its scripts calling omfp's own tools, and their nested calls going through the thread's approvals.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "../kernel/support.ts";
import { type Agents, agents, answer, callTool, newThread, prompt, stateOf } from "./support.ts";

const running: Agents[] = [];

afterEach(async () => {
  for (const a of running.splice(0)) await a.cleanup();
});

async function started(...args: Parameters<typeof agents>): Promise<Agents> {
  const a = await agents(...args);
  running.push(a);
  return a;
}

/**
 * How long a script's answer and a test may take: a script's first call starts its QuickJS sandbox and the
 * workspace host's eval cold, which alongside the other agent tests can outlast the default bounds.
 */
const SCRIPT_MS = 30_000;
const TEST_MS = 60_000;

/** Whether a new thread of the workspace is offered `codemode` (the tools its system messages declare). */
async function offered(a: Agents): Promise<boolean> {
  const thread = await newThread(a);
  const system = await answer(a, thread, "system: ", await prompt(a, thread, "system prompt"), SCRIPT_MS);
  expect(system).toContain('"name":"omfp_call"');
  return system.includes('"name":"codemode"');
}

const settings = (codemode: boolean) =>
  `export default (ctx) => { ctx.settings({ agents: { codemode: ${codemode} } }); };`;

// spec: AGT-412
test(
  "codemode is offered by default",
  async () => {
    expect(await offered(await started())).toBe(true);
  },
  TEST_MS,
);

// spec: AGT-412, DMN-1207
test(
  "agents.codemode false in the user's init file removes it; a workspace's init file turns it back on",
  async () => {
    const a = await started({}, { userInit: settings(false) });
    expect(await offered(a)).toBe(false);
    mkdirSync(join(a.folder, ".omfp"), { recursive: true });
    writeFileSync(join(a.folder, ".omfp", "init.ts"), settings(true));
    await a.client.call("workspaces.reload_init", { workspaceId: a.workspaceId });
    expect(await offered(a)).toBe(true);
  },
  TEST_MS,
);

// spec: AGT-413, AGT-527, PRT-454
test(
  "a codemode script discovers and calls omfp's own tools",
  async () => {
    const a = await started({ "hello.txt": "hello from the workspace\n" });
    const thread = await newThread(a);
    const code = [
      'text(await api("omfp_call"));',
      'const listed = JSON.parse(await tools.omfp_call({ method: "workspaces.list" }));',
      'const evaluated = await tools.omfp_eval({ code: "return 6 * 7" });',
      'const file = await tools.read({ path: "hello.txt" });',
      "return { workspaces: listed.workspaces.length, evaluated, file };",
    ].join("\n");
    const result = await callTool(a, thread, "codemode", { code }, SCRIPT_MS);
    expect(result.text).toStartWith("Script completed");
    expect(result.text).toContain("omfp_call(");
    expect(result.text).toContain('"workspaces":1');
    expect(result.text).toContain('"evaluated":"42"');
    expect(result.text).toContain("hello from the workspace");
    // The script's calls reach the window as runs of their own under the codemode call, and stay recorded on its result.
    const state = stateOf(a, thread);
    const script = state.tools.findLast((run) => run.tool_name === "codemode");
    const nested = state.tools.filter((run) => run.parent_tool_call_id === script?.tool_call_id);
    expect(nested.map((run) => [run.tool_name, run.status])).toEqual([
      ["omfp_call", "succeeded"],
      ["omfp_eval", "succeeded"],
      ["read", "succeeded"],
    ]);
    const recorded = state.transcript.findLast(
      (entry) => entry.message.role === "toolResult" && entry.message.toolCallId === script?.tool_call_id,
    )?.message;
    const record = recorded?.nestedCalls as { calls: { name: string }[] } | undefined;
    expect(record?.calls.map((call) => call.name)).toEqual(["omfp_call", "omfp_eval", "read"]);
  },
  TEST_MS,
);

// spec: AGT-414, DMN-953
test(
  "in always-ask the script asks, showing its code, then its nested bash asks too; a denial fails the call",
  async () => {
    const a = await started();
    const thread = await newThread(a);
    await a.client.call("threads.update", { threadId: thread, approvalMode: "always-ask" });
    const code = 'return await tools.bash({ command: "echo nested" });';
    const before = await prompt(a, thread, JSON.stringify({ calls: [{ name: "codemode", args: { code } }] }));
    const questions: string[] = [];
    for (const confirmed of [true, false]) {
      let asked: { id: string } | undefined;
      await until(
        a.client,
        `question ${questions.length + 1}`,
        (model) => {
          asked = model
            .thread(thread)
            ?.state.interactions.find((request) => !questions.includes(JSON.stringify(request)));
          return asked !== undefined;
        },
        SCRIPT_MS,
      );
      questions.push(JSON.stringify(asked));
      await a.client.call("interaction.respond", {
        threadId: thread,
        interactionId: asked?.id ?? "",
        response: { confirmed },
      });
    }
    expect(questions[0]).toContain(`codemode: ${JSON.stringify(code).slice(1, -1)}`);
    expect(questions[1]).toContain("bash: echo nested");
    const text = await answer(a, thread, "results: ", before, SCRIPT_MS);
    expect(text).toContain("Script failed");
    expect(text).toContain("Denied: the user did not allow this tool call.");
    expect(stateOf(a, thread).interactions).toEqual([]);
  },
  TEST_MS,
);
