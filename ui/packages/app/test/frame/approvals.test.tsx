/** L4: `:approvals [mode]` on the selected thread (UI-1050) over a fake client. */

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import { GlobalCommands } from "../../src/frame/commands.tsx";
import { ERRORS, type OmfpHost, SELECTED_THREAD, SUCCESSES } from "../../src/sdk/index.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { renderWithHost, testHost } from "../support/host.tsx";

afterEach(cleanup);

function setup() {
  const base = testHost();
  base.host.window.set(SELECTED_THREAD, "t1");
  const test = renderWithHost(
    <GlobalCommands viewIds={[]} currentView={undefined} widgets={[]} addWidget={() => Promise.resolve(false)} />,
    base,
  );
  test.client.connected();
  test.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "checkout", "w1")] });
  test.flush();
  return test;
}

const successes = (host: OmfpHost) => host.window.get(SUCCESSES).map((success) => success.text);

describe(":approvals", () => {
  // spec: UI-1050
  // spec: PRT-450
  test("completes the four modes, sets one with threads.update and says the current one without a mode", async () => {
    const test = setup();
    expect(test.host.commands.resolve("approvals")?.args?.([])).toEqual([
      "yolo",
      "write",
      "always-ask",
      "always-ask-cached",
    ]);
    test.client.answers.set("threads.update", () => thread("t1", "checkout", "w1"));
    act(() => {
      test.host.commands.run("approvals", ["always-ask"]);
    });
    await waitFor(() => expect(successes(test.host)).toEqual(["Approval mode set to always-ask"]));
    expect(test.client.callsTo("threads.update").map((call) => call.params)).toEqual([
      { threadId: "t1", approvalMode: "always-ask" },
    ]);

    // Without a mode it reads the thread's summary (PRT-450), no call.
    act(() => {
      test.host.commands.run("approvals", []);
    });
    await waitFor(() => expect(successes(test.host).at(-1)).toBe("This thread's approval mode: yolo"));
    act(() => {
      test.client.indexEvents({
        kind: "thread_upserted",
        thread: { ...thread("t1", "checkout", "w1"), approvalMode: "always-ask" },
      });
      test.flush();
    });
    act(() => {
      test.host.commands.run("approvals", []);
    });
    await waitFor(() => expect(successes(test.host).at(-1)).toBe("This thread's approval mode: always-ask"));
    expect(test.client.callsTo("thread.session")).toEqual([]);
  });

  // spec: UI-1050
  test("an unknown mode is an error toast and changes nothing", () => {
    const test = setup();
    act(() => {
      test.host.commands.run("approvals", ["careful"]);
    });
    expect(test.host.window.get(ERRORS).map(({ text }) => text)).toEqual([
      "Unknown approval mode careful: use yolo, write, always-ask or always-ask-cached",
    ]);
    expect(test.client.callsTo("threads.update")).toEqual([]);
  });
});
