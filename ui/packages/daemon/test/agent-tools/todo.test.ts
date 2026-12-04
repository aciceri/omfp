// The `todo` tool in a real thread host on a scripted model: omp's result shape (which the app's todo card and
// `omfp:todos` read through `@omfp/core`'s `todo_phases`), one reminder per run about open tasks, and the list read back
// from the session by a new host.

import { expect, test } from "bun:test";
import { isObject, replay, type ThreadState } from "@omfp/core";
import { toolCard } from "../../../app/src/vm/tool.ts";
import { TODO_REMINDER } from "../../src/pi/features/todo.ts";
import { transcript } from "../thread/support.ts";
import { thread, useSandbox } from "./support.ts";

const sandbox = useSandbox();

function todoDetails(state: ThreadState): unknown[] {
  return state.tools
    .filter((run) => run.tool_name === "todo")
    .map((run) => (isObject(run.result) ? run.result.details : undefined));
}

function reminders(state: ThreadState): number {
  return state.transcript.filter(
    ({ message }) => message.role === "custom" && message.customType === TODO_REMINDER && message.display === false,
  ).length;
}

// spec: AGT-400
// spec: AGT-520
// spec: AGT-403
test("todo keeps a phased list in omp's shape and reminds the agent once of open tasks", async () => {
  const host = await thread(sandbox.init());
  const state = await host.prompt("plan");
  expect(transcript(state)).toEqual([
    "user: plan",
    expect.stringContaining('call todo {"op":"init"'),
    expect.stringContaining("Remaining items (2):"),
    'assistant: call todo {"op":"done","task":"Read the code"}',
    expect.stringContaining("Remaining items (1):"),
    "assistant: Read the code.",
    expect.stringContaining("You stopped with 1 incomplete todo item(s):\n- Fix\n  - Write the tests"),
    'assistant: call todo {"op":"done","task":"Write the tests"}',
    expect.stringContaining("Remaining items: none."),
    "assistant: All done.",
  ]);
  expect(reminders(state)).toBe(1);
  expect(state.settled).toBe(true);
  // omp's `details`: the whole list after each change, the tasks each change completed.
  expect(todoDetails(state)).toEqual([
    {
      op: "init",
      storage: "session",
      phases: [
        { name: "Investigate", tasks: [{ content: "Read the code", status: "in_progress" }] },
        { name: "Fix", tasks: [{ content: "Write the tests", status: "pending" }] },
      ],
    },
    {
      op: "done",
      storage: "session",
      phases: [
        { name: "Investigate", tasks: [{ content: "Read the code", status: "completed" }] },
        { name: "Fix", tasks: [{ content: "Write the tests", status: "in_progress" }] },
      ],
      completedTasks: [{ phase: "Investigate", content: "Read the code" }],
    },
    {
      op: "done",
      storage: "session",
      phases: [
        { name: "Investigate", tasks: [{ content: "Read the code", status: "completed" }] },
        { name: "Fix", tasks: [{ content: "Write the tests", status: "completed" }] },
      ],
      completedTasks: [{ phase: "Fix", content: "Write the tests" }],
    },
  ]);
  // What `omfp:todos` shows.
  expect(state.todo_phases).toEqual([
    { name: "Investigate", tasks: [{ content: "Read the code", status: "completed" }] },
    { name: "Fix", tasks: [{ content: "Write the tests", status: "completed" }] },
  ]);
  // What the todo card in the chat shows.
  const last = state.tools.findLast((run) => run.tool_name === "todo");
  expect(toolCard(last?.tool_call_id ?? "", undefined, last, undefined, undefined).view).toEqual({
    kind: "todo",
    op: "done",
    phases: [
      { name: "Investigate", tasks: [{ content: "Read the code", status: "completed" }] },
      { name: "Fix", tasks: [{ content: "Write the tests", status: "completed" }] },
    ],
  });
}, 20_000);

// spec: AGT-401
// spec: AGT-520
test("the reminder comes once per run, and a new host reads the list back from the session", async () => {
  const init = sandbox.init();
  const first = await thread(init);
  const stubborn = await first.prompt("stubborn");
  expect(transcript(stubborn).slice(-3)).toEqual([
    "assistant: Stopping.",
    expect.stringContaining("- Tasks\n  - Never done"),
    "assistant: Still stopping.",
  ]);
  expect(reminders(stubborn)).toBe(1);
  first.host.stop();

  const second = await thread(init);
  // The restored transcript gives the list back to the windows…
  const history = second.events.find((event) => event.kind === "history");
  expect(replay(history === undefined ? [] : [history]).todo_phases).toEqual([
    { name: "Tasks", tasks: [{ content: "Never done", status: "in_progress" }] },
  ]);
  // …and to the tool.
  const viewed = await second.prompt("view");
  const view = viewed.tools.find((run) => run.tool_name === "todo" && run.tool_call_id === "call_view");
  expect(JSON.stringify(view?.result)).toContain("Never done [in_progress] (Tasks)");
  expect(isObject(view?.result) ? view.result.details : undefined).toEqual({
    op: "view",
    storage: "session",
    phases: [{ name: "Tasks", tasks: [{ content: "Never done", status: "in_progress" }] }],
  });
  // A new run, a new reminder.
  expect(reminders(viewed)).toBe(2);
}, 20_000);

// spec: AGT-400
// spec: AGT-520
test("a call without op is read by its shape, and a reply asking the user gets no reminder", async () => {
  const host = await thread(sandbox.init());
  const state = await host.prompt("flat");
  expect(todoDetails(state)).toEqual([
    {
      op: "append",
      storage: "session",
      phases: [{ name: "Solo", tasks: [{ content: "Only task", status: "in_progress" }] }],
    },
  ]);
  expect(transcript(state).at(-1)).toBe("assistant: Should I go on?");
  expect(reminders(state)).toBe(0);
}, 20_000);

// spec: AGT-521
test("task_wait, job_wait and the conventions tell the agent to end its turn rather than wait for what reaches it as a message", async () => {
  const host = await thread(sandbox.init());
  const state = await host.prompt("waits");
  const said: Record<string, string | undefined> = JSON.parse(
    (transcript(state).at(-1) ?? "").replace(/^assistant: /, ""),
  );
  for (const name of ["task_wait", "job_wait"]) {
    const description = said[name] ?? `${name} missing`;
    expect(description).toContain("never call this just to keep your turn alive");
    expect(description).toContain("end your turn instead");
    expect(description).toContain("only when your very next step needs that result");
  }
  // The conventions say it too.
  expect(said.prompt).toContain("end your turn rather than wait in task_wait or job_wait");
}, 20_000);
