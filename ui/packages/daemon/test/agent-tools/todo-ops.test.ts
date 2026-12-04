// The `todo` tool's operations and reminder in the thread feature itself, with a fake pi extension API and session
// branch: every op, how a `task` string names several tasks, the errors that leave the list as it was, and when a
// settling run gets its reminder. `todo.test.ts` runs the same feature in a real thread host.

import { expect, test } from "bun:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { AGENT_JOBS } from "../../src/features/jobs/contract.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { SubagentKernelMethods } from "../../src/pi/features/subagents/contract.ts";
import {
  branchPhases,
  reminderText,
  TODO_REMINDER,
  type TodoDetails,
  type TodoPhase,
  todoFeature,
} from "../../src/pi/features/todo.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

/**
 * One `todo` tool on a session whose branch holds `branch`'s entries; `jobs` are the agent's running jobs, `children`
 * its running subagents (`null`: a kernel that does not answer).
 */
function todo(
  branch: unknown[] = [],
  { jobs = [] as string[], children = [] as string[] | null, memory = false } = {},
) {
  const tools = new Map<string, ToolDefinition>();
  const handlers = new Map<string, Handler>();
  const sent: { message: unknown; options: unknown }[] = [];
  const pi = {
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }),
  } as unknown as ExtensionAPI;
  const host = {
    callKernel: (method: string) => {
      if (method === AGENT_JOBS) return Promise.resolve({ jobIds: jobs });
      if (method === SubagentKernelMethods.running && children !== null)
        return Promise.resolve({ threadIds: children });
      return Promise.reject(new Error(method));
    },
  } as unknown as ThreadHostContext;
  todoFeature.extension?.(pi, host);
  const tool = tools.get("todo");
  if (tool === undefined) throw new Error("no todo tool");
  const ctx = {
    sessionManager: { getBranch: () => branch, getSessionFile: () => (memory ? undefined : "/session.jsonl") },
  };
  const call = async (args: Record<string, unknown>) => {
    const params = tool.prepareArguments ? tool.prepareArguments(args) : args;
    const result = await tool.execute("call", params as never, undefined, undefined, ctx as never);
    const text = result.content.map((block) => ("text" in block ? block.text : "")).join("");
    return { text, details: result.details as TodoDetails, isError: "isError" in result && result.isError === true };
  };
  const hook = (name: string, event: unknown = {}) => handlers.get(name)?.(event, ctx);
  return { call, hook, sent };
}

/** `phases` as `phase: task=status, …` lines. */
const shown = (phases: TodoPhase[]) =>
  phases.map((phase) => `${phase.name}: ${phase.tasks.map((task) => `${task.content}=${task.status}`).join(", ")}`);

const PLAN = {
  op: "init",
  list: [
    { phase: "Investigate", items: ["Read config", "Reproduce bug"] },
    { phase: "Fix", items: ["Patch parser", "Add test"] },
  ],
};

// spec: AGT-400
test("start, done, drop, rm and append change the list; one task at most is in progress", async () => {
  const { call } = todo();
  expect(shown((await call(PLAN)).details.phases)).toEqual([
    "Investigate: Read config=in_progress, Reproduce bug=pending",
    "Fix: Patch parser=pending, Add test=pending",
  ]);

  let result = await call({ op: "start", task: "Patch parser" });
  expect(shown(result.details.phases)).toEqual([
    "Investigate: Read config=pending, Reproduce bug=pending",
    "Fix: Patch parser=in_progress, Add test=pending",
  ]);
  // Work done ahead of the earliest open phase is said to be so.
  result = await call({ op: "done", task: "Patch parser" });
  expect(result.details.completedTasks).toEqual([{ phase: "Fix", content: "Patch parser" }]);
  expect(result.text).toContain('Active phase 1/2 "Investigate" (0/2) — the in-progress pointer auto-advances');
  expect(result.text).toContain("    - [X] Patch parser");

  result = await call({ op: "drop", task: "Reproduce bug" });
  expect(result.text).toContain("    - [ ] Reproduce bug (dropped)");
  expect(result.details.completedTasks).toBeUndefined();

  // Without a phase, append goes to the in-progress task's phase.
  result = await call({ op: "append", items: ["Check logs"] });
  expect(shown(result.details.phases)[0]).toBe(
    "Investigate: Read config=in_progress, Reproduce bug=abandoned, Check logs=pending",
  );
  result = await call({ op: "append", phase: "Ship", items: ["Release"] });
  expect(shown(result.details.phases)[2]).toBe("Ship: Release=pending");

  result = await call({ op: "rm", items: ["Check logs"] });
  expect(shown(result.details.phases)[0]).toBe("Investigate: Read config=in_progress, Reproduce bug=abandoned");
  result = await call({ op: "rm", phase: "Ship" });
  expect(shown(result.details.phases)[2]).toBe("Ship: ");

  // A whole phase is done, its dropped tasks too.
  result = await call({ op: "done", phase: "Investigate" });
  expect(result.details.completedTasks).toEqual([
    { phase: "Investigate", content: "Read config" },
    { phase: "Investigate", content: "Reproduce bug" },
  ]);
  expect(shown(result.details.phases)[1]).toBe("Fix: Patch parser=completed, Add test=in_progress");

  result = await call({ op: "view" });
  expect(result.details.op).toBe("view");
  expect(result.details.storage).toBe("session");
  expect(result.text).toContain("Remaining items (1):\n  - Add test [in_progress] (Fix)");
  expect(result.text).toContain("Overall: 3/4 done, 1 open.");
  expect(result.details.completedTasks).toBeUndefined();

  result = await call({ op: "done", task: "Add test" });
  expect(result.text).toContain("Remaining items: none.");
  expect(result.text).toContain('Active phase 3/3 "Ship" (0/0).');
  expect(shown((await call({ op: "init", list: [] })).details.phases)).toEqual([]);
  expect((await call({ op: "view" })).text).toBe("Todo list is empty.");
});

// spec: AGT-400
test("a task string names several tasks split on newlines, ; or , and quotes come off", async () => {
  const { call } = todo();
  await call({ op: "init", items: ["a", "b", "c, d", "e"] });
  // A task containing the delimiter is still named as a whole.
  let result = await call({ op: "done", task: "c, d" });
  expect(shown(result.details.phases)).toEqual(["Tasks: a=in_progress, b=pending, c, d=completed, e=pending"]);
  result = await call({ op: "done", task: '"a"; `b`' });
  expect(shown(result.details.phases)).toEqual(["Tasks: a=completed, b=completed, c, d=completed, e=in_progress"]);
  result = await call({ op: "drop", task: ["e"] });
  expect(result.details.completedTasks).toBeUndefined();
  expect(result.text).toContain("Remaining items: none.");
  // Words that name tasks only once split on spaces.
  await call({ op: "init", items: ["x", "y", "z"] });
  result = await call({ op: "done", task: "x y" });
  expect(shown(result.details.phases)).toEqual(["Tasks: x=completed, y=completed, z=in_progress"]);
  // Only some parts named: the parts are each looked up, and the unknown one fails the call.
  result = await call({ op: "done", task: "z\nmissing" });
  expect(result.isError).toBe(true);
  expect(result.text).toStartWith('Errors: Task "missing" not found');
  expect(shown(result.details.phases)).toEqual(["Tasks: x=completed, y=completed, z=in_progress"]);
});

// spec: AGT-400
test("a call with any error changes nothing and says what is wrong", async () => {
  const { call } = todo();
  const errors = async (args: Record<string, unknown>) => {
    const result = await call(args);
    expect(result.isError).toBe(true);
    return result.text;
  };
  expect(await errors({ op: "done", task: "Read config" })).toBe(
    'Errors: Task "Read config" not found (todo list is empty — was it replaced or not yet created?)',
  );
  expect(await errors({ op: "init" })).toContain("Missing list for init operation; init wants list:");
  await call(PLAN);
  expect(await errors({ op: "done", task: "task-1" })).toContain(
    'Task "task-1" not found. Tasks are referenced by content, not by IDs',
  );
  expect(await errors({ op: "start", task: ["Read config", "Add test"] })).toContain(
    "start takes a single task: only one task can be in progress",
  );
  expect(await errors({ op: "start" })).toContain("Missing task content");
  expect(await errors({ op: "done" })).toContain("done needs a task, items or a phase");
  expect(await errors({ op: "drop", phase: "Nope" })).toContain('Phase "Nope" not found');
  expect(await errors({ op: "rm" })).toContain("rm needs a task, items or a phase");
  expect(await errors({ op: "rm", phase: "Nope" })).toContain('Phase "Nope" not found');
  expect(await errors({ op: "append", phase: "", items: ["x"] })).toContain("Missing phase name for append operation");
  expect(await errors({ op: "append", items: [] })).toContain("Missing items for append operation");
  expect(await errors({ op: "append", items: ["Add test", "new", "new"] })).toContain(
    'Task "Add test" already exists; Task "new" already exists',
  );
  const object = `{"phase":"Fix","items":["${"x".repeat(90)}"]}`;
  expect(await errors({ op: "append", items: [object] })).toContain(
    `Task entries must be plain strings, got ${object.slice(0, 80)}…; group tasks into phases`,
  );
  expect(
    await errors({
      op: "init",
      list: [
        { phase: "A", items: ["x", "x"] },
        { phase: "A", items: ["[1]"] },
      ],
    }),
  ).toContain('Duplicate task "x" in init list; Duplicate phase "A" in init list; Task entries must be plain strings');
  // The list is still the plan's.
  const { details } = await call({ op: "view" });
  expect(shown(details.phases)).toEqual([
    "Investigate: Read config=in_progress, Reproduce bug=pending",
    "Fix: Patch parser=pending, Add test=pending",
  ]);
});

// spec: AGT-400
test("a call without op is read by its shape, and a list without a file lives in memory", async () => {
  const { call } = todo([], { memory: true });
  let result = await call({ items: ["one"] });
  expect(result.details).toMatchObject({ op: "init", storage: "memory" });
  result = await call({ items: ["two"], phase: "Later" });
  expect(result.details.op).toBe("append");
  expect(shown(result.details.phases)).toEqual(["Tasks: one=in_progress", "Later: two=pending"]);
  // A list replaces the one there.
  result = await call({ list: [{ phase: "P", items: ["three"] }] });
  expect(result.details.op).toBe("init");
  expect(shown(result.details.phases)).toEqual(["P: three=in_progress"]);
});

// spec: AGT-401
test("the list is read back from the branch's last successful, state-changing todo result", () => {
  const entry = (message: Record<string, unknown>) => ({ type: "message", message });
  const result = (details: unknown, isError = false) =>
    entry({ role: "toolResult", toolName: "todo", isError, details });
  const phases = [{ name: "P", tasks: [{ content: "old", status: "blocked" }] }];
  const manager = (branch: unknown[]) => ({ getBranch: () => branch }) as never;
  expect(
    branchPhases(
      manager([
        result({ op: "init", phases }),
        result({ op: "view", phases: [] }),
        result({ op: "done", phases: [] }, true),
        result({ op: "done", phases: [{ name: "P", tasks: [{ content: "x", status: "weird" }] }] }),
        result("not details"),
        entry({ role: "toolResult", toolName: "bash", details: { phases: [] } }),
        entry({ role: "user", content: "hi" }),
        { type: "custom" },
      ]),
    ),
  ).toEqual([{ name: "P", tasks: [{ content: "old", status: "pending" }] }]);
  expect(branchPhases(manager([]))).toEqual([]);
});

// spec: AGT-401
test("a new session and a navigation read the list from the branch", async () => {
  const branch: unknown[] = [];
  const { call, hook } = todo(branch);
  await call(PLAN);
  branch.push({
    type: "message",
    message: {
      role: "toolResult",
      toolName: "todo",
      details: { op: "init", phases: [{ name: "Other", tasks: [{ content: "z", status: "pending" }] }] },
    },
  });
  hook("session_tree");
  expect(shown((await call({ op: "view" })).details.phases)).toEqual(["Other: z=pending"]);
  branch.length = 0;
  hook("session_start");
  expect((await call({ op: "view" })).text).toBe("Todo list is empty.");
});

const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const settle = (text: string, outcome = "completed") => ({
  outcome,
  context: { contextMessages: [assistant("earlier"), { role: "user", content: "x" }, assistant(text)] },
});

// spec: AGT-520
test("a completed run with open tasks gets one reminder; none after a question, a failure, with jobs or subagents running", async () => {
  const { call, hook, sent } = todo();
  await hook("agent_before_settle", settle("done"));
  expect(sent).toEqual([]);

  await call(PLAN);
  await hook("agent_before_settle", settle("Should I go on?\n\n**Which one?**"));
  await hook("agent_before_settle", settle("done", "aborted"));
  expect(sent).toEqual([]);

  await hook("agent_before_settle", settle("Done for now."));
  expect(sent).toEqual([
    {
      message: {
        customType: TODO_REMINDER,
        content: [{ type: "text", text: reminderText((await call({ op: "view" })).details.phases) }],
        display: false,
      },
      options: { triggerTurn: true, deliverAs: "followUp" },
    },
  ]);
  await hook("agent_before_settle", settle("Done for now."));
  expect(sent.length).toBe(1);
  // The next run may be reminded again.
  hook("agent_settled");
  await hook("agent_before_settle", settle("Done for now."));
  expect(sent.length).toBe(2);

  const busy = todo([], { jobs: ["job-1"] });
  await busy.call(PLAN);
  await busy.hook("agent_before_settle", settle("Waiting on the build."));
  expect(busy.sent).toEqual([]);

  // Running subagents report as messages: the agent may end its turn until then.
  const delegating = todo([], { children: ["child-1"] });
  await delegating.call(PLAN);
  await delegating.hook("agent_before_settle", settle("Waiting on the subagents."));
  expect(delegating.sent).toEqual([]);
  // A kernel that does not say counts none.
  const unknown = todo([], { children: null });
  await unknown.call(PLAN);
  await unknown.hook("agent_before_settle", settle("Done for now."));
  expect(unknown.sent.length).toBe(1);
});

// spec: AGT-520
test("the reminder lists the open tasks by phase", () => {
  expect(
    reminderText([
      { name: "A", tasks: [{ content: "done", status: "completed" }] },
      {
        name: "B",
        tasks: [
          { content: "x", status: "in_progress" },
          { content: "y", status: "pending" },
          { content: "z", status: "abandoned" },
        ],
      },
    ]),
  ).toBe(
    [
      "<system-reminder>",
      "You stopped with 2 incomplete todo item(s):",
      "- B\n  - x\n  - y",
      "",
      "Please continue working on these tasks or mark them complete (or drop them) if finished.",
      "</system-reminder>",
    ].join("\n"),
  );
  expect(reminderText([{ name: "A", tasks: [{ content: "done", status: "completed" }] }])).toBeUndefined();
});
