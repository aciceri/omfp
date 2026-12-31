/** L4: `omfp:background` over a fake client (UI-271..UI-273), fed the recorded async `bash` fixture. */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { ThreadEvent } from "@omfp/core";
import type { ThreadSummary } from "@omfp/protocol";
import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BACKGROUND_MEMORY } from "../../../app/src/sdk/background.ts";
import { OPEN_BACKGROUND_JOB, REVEAL_WIDGET, SELECTED_THREAD } from "../../../app/src/sdk/index.ts";
import { ClockContext } from "../../../app/src/widgets/chat/state.ts";
import { renderWithHost, testHost } from "../../../app/test/support/host.tsx";
import { fixtureEvents, isEvent, summary } from "../../../app/test/widgets/chat/fixtures.ts";
import { ManualClock } from "../../../app/test/widgets/chat/harness.tsx";
import { BackgroundWidget } from "../../src/widgets/background/index.ts";

afterEach(cleanup);

const THREAD = "01T";
const bash = fixtureEvents("async_bash_tool_call");
/** Up to the call's end: the job runs. */
const running = bash.slice(0, bash.findIndex(isEvent("tool_execution_end")) + 1);
function setup(threadEvents: readonly ThreadEvent[], thread: ThreadSummary = summary(THREAD), clock?: ManualClock) {
  const base = testHost();
  base.client.answers.set("thread.prompt", () => ({}));
  base.host.window.set(SELECTED_THREAD, THREAD);
  const ui = <BackgroundWidget />;
  const test = renderWithHost(clock === undefined ? ui : <ClockContext value={clock}>{ui}</ClockContext>, base);
  test.client.connected();
  test.client.index({ threads: [thread] });
  test.client.thread(THREAD, threadEvents);
  test.flush();
  return { ...test, user: userEvent.setup() };
}

function rows() {
  return screen.getAllByTestId("background-row").map((row) => [row.dataset.id, row.dataset.status]);
}

describe("omfp:background", () => {
  // spec: UI-271
  test("a running job: its command, state and last line", () => {
    setup(running);
    expect(rows()).toEqual([["bg_1", "running"]]);
    expect(screen.getByTestId("background-label").textContent).toBe("sleep 1; echo bg-output-42");
    expect(screen.getByTestId("background-state").textContent).toBe("running");
    // The call's own result is omp's notice to the model: no output yet.
    expect(screen.queryByTestId("background-last-line")).toBeNull();
  });

  // spec: UI-1258
  test("running rows show progress with the note in a tooltip, counting down on the window clock", async () => {
    const clock = new ManualClock(10_000);
    const job = {
      jobId: "bg_1",
      command: "build",
      exitCode: null,
      state: "running" as const,
      progress: { percent: 60, etaAt: 14_000, note: "Compiling" },
    };
    const test = setup(running, { ...summary(THREAD), agentJobs: [job] }, clock);
    const row = screen.getByTestId("background-row");
    expect(screen.getByTestId("background-progress").textContent).toBe("60% · ~4s");
    expect(row.getAttribute("title")).toContain("Compiling");
    act(() => clock.advance(2_000));
    expect(screen.getByTestId("background-progress").textContent).toBe("60% · ~2s");
    await test.user.click(row);
    expect(test.host.window.get(REVEAL_WIDGET)?.reference).toBe("omfp:chat");
    test.client.threadEvents(THREAD, ...bash.slice(running.length));
    test.flush();
    expect(screen.queryByTestId("background-progress")).toBeNull();
  });

  // spec: UI-680, UI-681
  test("a job seen a moment ago runs for no time yet, however the wall clock jumps", () => {
    // Each wall-clock reading is 181 ms after the previous one (a clock that moves under the window, or readings taken
    // at different moments): the durations run on the window's monotonic clock, from when it first saw the job.
    let wall = 1_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => {
      wall += 181;
      return wall;
    });
    try {
      setup(running);
      expect(screen.getByTestId("background-duration").textContent).toBe("0 ms");
    } finally {
      clock.mockRestore();
    }
  });

  // spec: UI-271
  test("a running job's output: its last line", () => {
    // Up to the job's completed frame: its last running frame has output.
    setup(bash.slice(0, bash.findLastIndex(isEvent("tool_execution_update"))));
    expect(screen.getByTestId("background-last-line").textContent).toBe("bg-output-42");
  });

  // spec: UI-271
  test("a finished job keeps its final output; nothing to stop", () => {
    setup(bash);
    expect(rows()).toEqual([["bg_1", "completed"]]);
    expect(screen.getByTestId("background-state").textContent).toBe("done");
    expect(screen.queryByTestId("background-stop")).toBeNull();
  });

  // spec: UI-272
  test("stopping a job asks the agent with a steer and shows the request", async () => {
    const test = setup(running);
    await test.user.click(screen.getByTestId("background-stop"));
    expect(test.client.callsTo("thread.prompt").map((call) => call.params)).toEqual([
      { threadId: THREAD, text: "Stop background job bg_1.", behavior: "steer" },
    ]);
    expect(screen.getByTestId("background-state").textContent).toBe("stop requested");
    expect(screen.queryByTestId("background-stop")).toBeNull();
  });

  // spec: UI-271, UI-400
  test("a job's row reveals the chat when its card is not shown, also when it is mounted in a tab not selected", async () => {
    const test = setup(running);
    await test.user.click(screen.getByRole("button", { name: "Show the card of background command bg_1" }));
    expect(test.host.window.get(REVEAL_WIDGET)?.reference).toBe("omfp:chat");
    act(() => test.host.window.set(REVEAL_WIDGET, undefined));
    // Hidden as `<Activity mode="hidden">` hides a tab's content.
    const hidden = document.createElement("div");
    hidden.style.setProperty("display", "none", "important");
    hidden.innerHTML = '<div data-testid="tool-card" data-call="call_bash_bg"></div>';
    document.body.append(hidden);
    try {
      await test.user.click(screen.getByRole("button", { name: "Show the card of background command bg_1" }));
      expect(test.host.window.get(REVEAL_WIDGET)?.reference).toBe("omfp:chat");
    } finally {
      hidden.remove();
    }
  });

  // spec: UI-2131, UI-271
  test("a job's row opens its call's square, then goes to the card it opened", async () => {
    const test = setup(running);
    const chat = document.createElement("div");
    chat.innerHTML = '<div role="option" data-call="call_bash_bg"></div>';
    const square = chat.firstElementChild as HTMLElement;
    const clicks: string[] = [];
    square.addEventListener("click", () => {
      clicks.push("square");
      chat.insertAdjacentHTML("beforeend", '<div data-testid="tool-card" data-call="call_bash_bg"></div>');
    });
    document.body.append(chat);
    try {
      const row = screen.getByRole("button", { name: "Show the card of background command bg_1" });
      await test.user.click(row);
      await test.user.click(row);
      // A second press does not close the card again.
      expect(clicks).toEqual(["square"]);
      expect(test.host.window.get(REVEAL_WIDGET)).toBeUndefined();
    } finally {
      chat.remove();
    }
  });

  // spec: UI-1072
  test("a left column's request opens its job's row once the thread holds it; another thread's waits", () => {
    const base = testHost();
    base.host.window.set(SELECTED_THREAD, THREAD);
    base.host.window.set(OPEN_BACKGROUND_JOB, { threadId: "01X", jobId: "bg_1", nonce: 1 });
    const test = renderWithHost(<BackgroundWidget />, base);
    test.client.connected();
    test.client.index({ threads: [summary(THREAD)] });
    test.client.thread(THREAD, running);
    test.flush();
    expect(test.host.window.get(OPEN_BACKGROUND_JOB)?.threadId).toBe("01X");
    expect(test.host.window.get(REVEAL_WIDGET)).toBeUndefined();
    act(() => test.host.window.set(OPEN_BACKGROUND_JOB, { threadId: THREAD, jobId: "bg_1", nonce: 2 }));
    expect(test.host.window.get(OPEN_BACKGROUND_JOB)).toBeUndefined();
    // As a press on the row: its card is not shown, the chat is revealed to scroll to it.
    expect(test.host.window.get(REVEAL_WIDGET)?.reference).toBe("omfp:chat");
  });

  // spec: UI-271
  test("nothing in the background", () => {
    setup(fixtureEvents("text_reply"));
    expect(screen.getByTestId("background-none").textContent).toContain("Nothing runs in the background");
  });

  // spec: UI-641, UI-642, UI-643
  test("finished rows: five in sight, the others under Finished (N), a failed one until opened, Clear finished", async () => {
    // Job `bg_<n>` of its own call, ending as `state`.
    const job = (events: readonly ThreadEvent[], n: number, state = "completed"): ThreadEvent[] =>
      JSON.parse(
        JSON.stringify(events)
          .replaceAll("call_bash_bg", `call_bash_bg${n}`)
          .replaceAll('"bg_1"', `"bg_${n}"`)
          .replaceAll('"state":"completed"', `"state":"${state}"`),
      );
    // One session: a `history` event would replace the transcript, dropping the runs of the calls before it.
    const later = (events: ThreadEvent[]) => events.filter((event) => event.kind !== "history");
    const finished = [2, 3, 4, 5, 6, 7, 8].flatMap((n) => later(job(bash, n)));
    const test = setup([...job(bash, 1, "failed"), ...finished, ...later(job(running, 9))]);
    const section = (testId: string) =>
      screen.queryAllByTestId(testId).flatMap((list) =>
        within(list)
          .getAllByTestId("background-row")
          .map((row) => row.dataset.id),
      );
    expect(section("background-running")).toEqual(["bg_9"]);
    // The failed job stays in sight beside the five most recently finished.
    expect(section("background-recent")).toEqual(["bg_8", "bg_7", "bg_6", "bg_5", "bg_4", "bg_1"]);
    const toggle = screen.getByTestId("background-older-toggle");
    expect([toggle.textContent, toggle.getAttribute("aria-expanded")]).toEqual(["Finished (2)", "false"]);
    await test.user.click(toggle);
    expect(section("background-older")).toEqual(["bg_3", "bg_2"]);

    // Opened, the failed job joins the others.
    await test.user.click(screen.getByRole("button", { name: "Show the card of background command bg_1" }));
    expect(section("background-recent")).toEqual(["bg_8", "bg_7", "bg_6", "bg_5", "bg_4"]);
    expect(section("background-older")).toEqual(["bg_3", "bg_2", "bg_1"]);

    // Clear finished leaves what runs, and the window remembers it.
    await test.user.click(screen.getByTestId("background-clear"));
    expect(screen.getAllByTestId("background-row").map((row) => row.dataset.id)).toEqual(["bg_9"]);
    expect(screen.queryAllByTestId("background-clear").length).toBe(0);
    expect(test.host.window.get(BACKGROUND_MEMORY)[THREAD]?.cleared.length).toBe(8);
  });
});
