/** L4: `omfp:todos` over a fake client (UI-082). */

import { afterEach, describe, expect, test } from "bun:test";
import type { ThreadEvent } from "@omfp/core";
import { cleanup, screen, within } from "@testing-library/react";
import { SELECTED_THREAD } from "../../../app/src/sdk/index.ts";
import { renderWithHost, testHost } from "../../../app/test/support/host.tsx";
import { fixtureEvents, summary } from "../../../app/test/widgets/chat/fixtures.ts";
import { TodosWidget } from "../../src/widgets/todos/index.ts";

afterEach(cleanup);

const THREAD = "01T";

function setup(events: readonly ThreadEvent[], select = true) {
  const base = testHost();
  if (select) {
    base.host.window.set(SELECTED_THREAD, THREAD);
  }
  const test = renderWithHost(<TodosWidget />, base);
  test.client.connected();
  test.client.index({ threads: [summary(THREAD)] });
  test.client.thread(THREAD, events);
  test.flush();
  return test;
}

describe("omfp:todos", () => {
  // spec: UI-082, UI-187, PRT-057
  test("each phase of the thread's todo list is a box titled on its border with its progress", () => {
    setup(fixtureEvents("todo_tool_calls"));
    const [phase] = screen.getAllByTestId("todos-phase");
    expect(phase?.classList.contains("omfp-bbox")).toBe(true);
    expect(within(phase as HTMLElement).getByRole("heading", { level: 2, name: "Tasks" })).toBeDefined();
    expect(phase?.querySelector(".omfp-bbox__end")?.textContent).toBe("2/2");
    expect(
      screen
        .getAllByTestId("todos-task")
        .map((task) => [task.querySelector(".omfp-todo__text")?.textContent, task.dataset.status]),
    ).toEqual([
      ["Read the code", "completed"],
      ["Fix the bug", "completed"],
    ]);
    expect(screen.queryByTestId("todos-goal")).toBeNull();
  });

  // spec: UI-082
  test("without a selected thread, an empty state", () => {
    setup([], false);
    expect(screen.getByTestId("todos-no-thread").textContent).toContain("No thread selected");
  });
});
