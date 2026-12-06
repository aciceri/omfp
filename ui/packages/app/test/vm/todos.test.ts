/** L0: the todo list (UI-1264), from the thread state. */

import { describe, expect, test } from "bun:test";
import { replay } from "@omfp/core";
import { todosView } from "../../src/vm/todos.ts";
import { fixtureEvents } from "../widgets/chat/fixtures.ts";

describe("todosView", () => {
  // spec: UI-1264, PRT-057
  test("the phases of the recorded todo calls, with their progress", () => {
    const view = todosView(replay(fixtureEvents("todo_tool_calls")));
    expect(view.phases.map((phase) => [phase.name, phase.progress])).toEqual([["Tasks", "2/2"]]);
    expect(view.phases[0]?.tasks.map((task) => [task.content, task.status, task.statusLabel])).toEqual([
      ["Read the code", "completed", "done"],
      ["Fix the bug", "completed", "done"],
    ]);
    expect(view.progress).toBe("2/2");
  });

  // spec: UI-1264
  test("empty phases are hidden and abandoned tasks do not count", () => {
    const view = todosView({
      todo_phases: [
        {
          name: "Build",
          tasks: [
            { content: "Widgets", status: "in_progress" },
            { content: "Old idea", status: "abandoned" },
            { content: "Reducer", status: "completed" },
          ],
        },
        { name: "Empty", tasks: [] },
      ],
    });
    expect(view.phases.map((phase) => phase.name)).toEqual(["Build"]);
    expect(view.phases[0]?.tasks[0]).toEqual({ content: "Widgets", status: "in_progress", statusLabel: "in progress" });
    expect(view.progress).toBe("1/2");
  });
});
