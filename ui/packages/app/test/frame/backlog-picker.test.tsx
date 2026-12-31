import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { BacklogPicker } from "../../src/frame/backlog-picker.tsx";
import { ClockContext, SELECTED_THREAD } from "../../src/sdk/index.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { renderWithHost } from "../support/host.tsx";
import { ManualClock } from "../widgets/chat/harness.tsx";

afterEach(cleanup);

// spec: UI-2117
test("threads.backlog ranks lagging chats first with depth, pace and wait age, and selects the chosen chat", () => {
  const clock = new ManualClock(300_000);
  const view = renderWithHost(
    <ClockContext value={clock}>
      <BacklogPicker />
    </ClockContext>,
  );
  view.client.index({
    workspaces: [workspace("alpha"), workspace("beta")],
    threads: [
      thread("idle", "Idle chat", "alpha"),
      thread("steady", "Steady chat", "alpha", {
        queue: {
          steering: 0,
          followUp: 2,
          enqueued: 2,
          processed: 2,
          oldestAt: 280_000,
          since: 250_000,
          lagging: false,
        },
      }),
      thread("slow-a", "Slow Antigravity", "beta", {
        queue: { steering: 0, followUp: 8, enqueued: 10, processed: 2, oldestAt: 60_000, since: 60_000, lagging: true },
      }),
      thread("slow-b", "Slow Codex", "alpha", {
        queue: {
          steering: 1,
          followUp: 3,
          enqueued: 5,
          processed: 1,
          oldestAt: 180_000,
          since: 180_000,
          lagging: true,
        },
      }),
    ],
  });
  view.flush();
  act(() => view.host.window.set(SELECTED_THREAD, "idle"));

  act(() => {
    view.host.commands.run("threads.backlog");
  });

  const options = screen.getAllByTestId("backlog-picker-option");
  expect(options.map((el) => el.getAttribute("data-id"))).toEqual(["slow-a", "slow-b", "steady"]);
  expect(options[0]?.textContent).toContain("beta · 8 queued · falling behind · 10 in / 2 out · oldest 4m");
  expect(options[1]?.textContent).toContain("alpha · 4 queued · falling behind · 5 in / 1 out · oldest 2m");
  expect(options[2]?.textContent).toContain("alpha · 2 queued · 2 in / 2 out · oldest 20s");

  fireEvent.keyDown(screen.getByTestId("backlog-picker-input"), { key: "Enter" });
  expect(view.host.window.get(SELECTED_THREAD)).toBe("slow-a");
  expect(screen.queryByTestId("backlog-picker")).toBeNull();
});

// spec: UI-2117
test("threads.backlog shows an empty message when no chats have queued messages", () => {
  const view = renderWithHost(<BacklogPicker />);
  view.client.index({
    workspaces: [workspace("alpha")],
    threads: [thread("idle", "Idle chat", "alpha")],
  });
  view.flush();
  act(() => {
    view.host.commands.run("threads.backlog");
  });
  expect(screen.getByTestId("backlog-picker").textContent).toContain("No chats have queued messages");
  fireEvent.keyDown(screen.getByTestId("backlog-picker-input"), { key: "Escape" });
  expect(screen.queryByTestId("backlog-picker")).toBeNull();
});
