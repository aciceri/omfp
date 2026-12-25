import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { ThreadPicker } from "../../src/frame/thread-picker.tsx";
import { SELECTED_THREAD } from "../../src/sdk/index.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { renderWithHost } from "../support/host.tsx";

afterEach(cleanup);

// spec: UI-022
test("fuzzy filtering and arrows preview live; Escape restores the original, Enter commits", () => {
  const test = renderWithHost(<ThreadPicker />);
  test.client.index({
    workspaces: [workspace("w1")],
    threads: [thread("t1", "Original", "w1"), thread("t2", "Alpha beta", "w1"), thread("t3", "Alpine boat", "w1")],
  });
  test.flush();
  act(() => test.host.window.set(SELECTED_THREAD, "t1"));
  const open = () =>
    act(() => {
      test.host.commands.run("threads.pick");
    });
  open();
  fireEvent.change(screen.getByTestId("thread-picker-input"), { target: { value: "apbt" } });
  expect(test.host.window.get(SELECTED_THREAD)).toBe("t2");
  fireEvent.keyDown(screen.getByTestId("thread-picker-input"), { key: "Escape" });
  expect(test.host.window.get(SELECTED_THREAD)).toBe("t1");
  open();
  fireEvent.change(screen.getByTestId("thread-picker-input"), { target: { value: "alb" } });
  fireEvent.keyDown(screen.getByTestId("thread-picker-input"), { key: "ArrowDown" });
  expect(test.host.window.get(SELECTED_THREAD)).toBe("t3");
  fireEvent.keyDown(screen.getByTestId("thread-picker-input"), { key: "Enter" });
  expect(test.host.window.get(SELECTED_THREAD)).toBe("t3");
  expect(screen.queryByTestId("thread-picker")).toBeNull();
});

// spec: UI-022
test("an empty result never loses the original selection, including a picker opened without a thread", () => {
  const test = renderWithHost(<ThreadPicker />);
  test.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "Alpha", "w1")] });
  test.flush();
  act(() => {
    test.host.commands.run("threads.pick");
  });
  fireEvent.change(screen.getByTestId("thread-picker-input"), { target: { value: "zzzz" } });
  fireEvent.keyDown(screen.getByTestId("thread-picker-input"), { key: "Enter" });
  expect(screen.getByTestId("thread-picker").textContent).toContain("No thread matches");
  fireEvent.keyDown(screen.getByTestId("thread-picker-input"), { key: "Escape" });
  expect(test.host.window.get(SELECTED_THREAD)).toBeUndefined();
});

// spec: UI-1983
test("the thread picker lists active threads most recently updated first, ties by position then id", () => {
  const test = renderWithHost(<ThreadPicker />);
  test.client.index({
    workspaces: [workspace("w1")],
    threads: [
      thread("t1", "Oldest", "w1", { updatedAt: 10, position: 0 }),
      thread("t2", "Tie second", "w1", { updatedAt: 20, position: 1 }),
      thread("t3", "Newest", "w1", { updatedAt: 30, position: 2 }),
      thread("t4", "Tie first", "w1", { updatedAt: 20, position: 0 }),
      thread("t5", "Archived newest", "w1", { updatedAt: 99, archivedAt: 99 }),
    ],
  });
  test.flush();
  act(() => {
    test.host.commands.run("threads.pick");
  });
  const ids = [...screen.getAllByTestId("thread-picker-option")].map((option) => option.getAttribute("data-id"));
  expect(ids).toEqual(["t3", "t4", "t2", "t1"]);
});
