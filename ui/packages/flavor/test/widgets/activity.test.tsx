/** L4: `omfp:activity` over a fake client (UI-241): the workspace method `activity.list` through `workspace.call`. */

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type FilePoll, SELECTED_THREAD, type WidgetInfoScope, WidgetScope } from "../../../app/src/sdk/index.ts";
import { thread, workspace } from "../../../app/test/support/fixtures.ts";
import { FakeClient, renderWithHost, testHost } from "../../../app/test/support/host.tsx";
import { DEFAULT_LAYOUT } from "../../src/layout.ts";
import { ActivityWidget } from "../../src/widgets/activity/index.ts";
import { activityRows, withNewer, withOlder } from "../../src/widgets/activity/rows.ts";
import type { ActivityEntry, ListActivityParams } from "../../src/widgets/activity/types.ts";
import { WIDGETS } from "../../src/widgets.ts";

const SCOPE: WidgetInfoScope = { instance: "omfp:activity", reference: "omfp:activity", workspaceId: "w1" };

afterEach(cleanup);

/** The host's poll, run by the test. */
class ManualPoll {
  readonly checks = new Set<() => void>();
  readonly poll: FilePoll = (check) => {
    this.checks.add(check);
    return () => {
      this.checks.delete(check);
    };
  };

  run(): void {
    act(() => {
      for (const check of [...this.checks]) {
        check();
      }
    });
  }
}

function entry(seq: number, threadId: string, method: string, params: unknown, error: string | null = null) {
  return { seq, at: 1_731_000_000_000 + seq, threadId, client: `thread/${threadId}`, method, params, error };
}

/** The workspace's log, newest last. */
const LOG: ActivityEntry[] = [
  entry(1, "t1", "jobs.start", { workspaceId: "w1", command: "make test" }),
  entry(2, "01JGONE", "thread.prompt", { threadId: "t1", text: "go" }, "thread busy"),
  entry(3, "t1", "threads.create", { workspace: { id: "w1" }, prompt: "fix it" }),
];

/** `activity.list` over `log` as `@omfp/flavor`'s `activity` answers it. */
function answer(log: readonly ActivityEntry[], params: ListActivityParams) {
  const matching = log
    .filter((candidate) => params.threadId === undefined || candidate.threadId === params.threadId)
    .filter((candidate) => params.before === undefined || params.before === null || candidate.seq < params.before)
    .filter((candidate) => params.after === undefined || params.after === null || candidate.seq > params.after)
    .reverse();
  const limit = params.limit ?? 2;
  return { entries: matching.slice(0, limit), more: matching.length > limit };
}

function setup(props: Record<string, unknown> = {}, methods?: string[]) {
  const poll = new ManualPoll();
  const log = [...LOG];
  const base = testHost(new FakeClient(), { filePoll: poll.poll });
  base.client.methodAnswers.set("activity.list", (params) => answer(log, params as ListActivityParams));
  const test = renderWithHost(
    <WidgetScope value={SCOPE}>
      <ActivityWidget {...props} />
    </WidgetScope>,
    base,
  );
  test.client.connected();
  test.client.index({
    workspaces: [{ ...workspace("w1"), name: "checkout" }],
    threads: [thread("t1", "orchestrator", "w1")],
  });
  test.client.views("w1", methods === undefined ? {} : { methods });
  test.flush();
  return { ...test, poll, log, user: userEvent.setup() };
}

function seqs(): number[] {
  return screen.queryAllByTestId("activity-row").map((row) => Number(row.dataset.seq));
}

function texts(testid: string): string[] {
  return screen.queryAllByTestId(testid).map((element) => element.textContent ?? "");
}

describe("omfp:activity", () => {
  // spec: UI-241, PRT-086
  test("the log newest first: thread, method, what the params name and the error; older pages on request", async () => {
    const { client, user } = setup();
    await waitFor(() => expect(seqs()).toEqual([3, 2]));
    expect(texts("activity-thread")).toEqual(["orchestrator", "01JGONE"]);
    expect(texts("activity-method")).toEqual(["threads.create", "thread.prompt"]);
    expect(texts("activity-target")).toEqual(["checkout", "orchestrator"]);
    expect(texts("activity-error")).toEqual(["failed: thread busy"]);
    expect(screen.getAllByTestId("activity-row")[1]?.dataset.failed).toBe("true");
    const [known, gone] = screen.getAllByTestId("activity-thread");
    expect(known?.hasAttribute("disabled")).toBe(false);
    expect(gone?.hasAttribute("disabled")).toBe(true);

    await user.click(screen.getByTestId("activity-older"));
    await waitFor(() => expect(seqs()).toEqual([3, 2, 1]));
    expect(texts("activity-target")[2]).toBe("checkout · make test");
    expect(screen.queryAllByTestId("activity-older").length).toBe(0);
    expect(client.methodCalls("activity.list").map((call) => call.params)).toEqual([{}, { before: 2 }]);
    for (const call of client.callsTo("workspace.call")) {
      expect(call.params).toMatchObject({ workspaceId: "w1" });
    }
  });

  // spec: UI-241
  test("newer entries arrive on the poll; a page that left some out starts again from the newest", async () => {
    const { client, poll, log } = setup();
    await waitFor(() => expect(seqs()).toEqual([3, 2]));
    poll.run();
    await waitFor(() => expect(client.methodCalls("activity.list").length).toBe(2));
    expect(seqs()).toEqual([3, 2]);

    log.push(entry(4, "t1", "views.mount", { workspaceId: "w1" }));
    poll.run();
    await waitFor(() => expect(seqs()).toEqual([4, 3, 2]));
    expect(client.methodCalls("activity.list")[2]?.params).toEqual({ after: 3 });

    log.push(entry(5, "t1", "a", {}), entry(6, "t1", "b", {}), entry(7, "t1", "c", {}));
    poll.run();
    await waitFor(() => expect(seqs()).toEqual([7, 6]));
    expect(screen.getByTestId("activity-older")).toBeDefined();
  });

  // spec: UI-241
  test("a thread's name selects it; This thread keeps the selected thread's entries", async () => {
    const { client, host, user } = setup();
    await waitFor(() => expect(seqs()).toEqual([3, 2]));
    expect(screen.getByTestId("activity-this-thread").hasAttribute("disabled")).toBe(true);
    await user.click(screen.getAllByTestId("activity-thread")[0] ?? document.body);
    expect(host.window.get(SELECTED_THREAD)).toBe("t1");

    await user.click(screen.getByTestId("activity-this-thread"));
    await waitFor(() => expect(seqs()).toEqual([3, 1]));
    expect(client.methodCalls("activity.list").at(-1)?.params).toEqual({ threadId: "t1" });
    expect(screen.getByTestId("activity-this-thread").getAttribute("aria-pressed")).toBe("true");
  });

  // spec: UI-241
  test("the threadId prop fixes the thread; an empty log says so", async () => {
    const { client } = setup({ threadId: "01JQUIET" });
    await screen.findByTestId("activity-empty");
    expect(client.methodCalls("activity.list").map((call) => call.params)).toEqual([{ threadId: "01JQUIET" }]);
    expect(screen.queryAllByTestId("activity-this-thread").length).toBe(0);
  });

  // spec: UI-241, UI-300
  test("a built-in `:widget add` offers, not in the default view", () => {
    expect(Object.keys(WIDGETS)).toContain("activity");
    expect(JSON.stringify(DEFAULT_LAYOUT)).not.toContain("omfp:activity");
  });

  // spec: UI-241
  test("pages join without repeating or skipping entries", () => {
    const [one, two, three] = LOG;
    if (one === undefined || two === undefined || three === undefined) {
      throw new Error("fixture");
    }
    const shown = { entries: [three, two], more: true };
    expect(withNewer(shown, { entries: [three], more: false })).toBe(shown);
    expect(withNewer(shown, { entries: [entry(4, "t1", "x", {})], more: true }).entries.map((e) => e.seq)).toEqual([4]);
    expect(withOlder(shown, { entries: [two, one], more: false })).toEqual({ entries: [three, two, one], more: false });
    const rows = activityRows([entry(9, "t1", "m", null)], new Map(), new Map(), "New thread");
    expect(rows[0]).toMatchObject({ thread: "t1", known: false, target: undefined, error: null });
  });

  // spec: UI-241
  test("a workspace that declares no activity.list (no flavor's activity) says so and calls nothing", () => {
    const { client } = setup({}, []);
    expect(screen.getByTestId("activity-unavailable").textContent).toContain("keeps no activity log");
    expect(client.callsTo("workspace.call")).toHaveLength(0);
  });
});
