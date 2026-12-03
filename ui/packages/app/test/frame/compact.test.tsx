/** L4: `:compact` on the selected thread (UI-910, UI-911) over a fake client. */

import { afterEach, describe, expect, test } from "bun:test";
import { CallError } from "@omfp/client";
import type { ThreadSummary } from "@omfp/protocol";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { GlobalCommands } from "../../src/frame/commands.tsx";
import { Toasts } from "../../src/frame/status.tsx";
import { DEFAULT_BINDINGS } from "../../src/keymap/keymap.ts";
import { ERRORS, type OmfpHost, SELECTED_THREAD, SUCCESSES } from "../../src/sdk/index.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { renderWithHost, testHost } from "../support/host.tsx";

afterEach(cleanup);

function setup(summary: ThreadSummary = thread("t1", "checkout", "w1")) {
  const base = testHost();
  base.host.window.set(SELECTED_THREAD, summary.id);
  const test = renderWithHost(
    <>
      <GlobalCommands viewIds={[]} currentView={undefined} widgets={[]} addWidget={() => Promise.resolve(false)} />
      <Toasts />
    </>,
    base,
  );
  test.client.connected();
  test.client.index({ workspaces: [workspace("w1")], threads: [summary] });
  test.flush();
  return test;
}

const successes = (host: OmfpHost) => host.window.get(SUCCESSES).map((success) => success.text);

describe(":compact", () => {
  // spec: UI-910, UI-911
  test("compacts the selected thread with the words after it as the summary's focus, then says how big it was", async () => {
    const test = setup();
    test.client.answers.set("thread.compact", () => ({
      summary: "We fixed the cart",
      firstKeptEntryId: "e9",
      tokensBefore: 123_456,
    }));
    act(() => {
      expect(test.host.commands.run("compact", ["keep", "the", "API", "decisions"])).toBe(true);
    });
    await waitFor(() => expect(successes(test.host)).toEqual(["Compacted the context (it held 123k tokens)"]));
    expect(screen.getByTestId("success").dataset.tone).toBe("success");
    expect(test.client.callsTo("thread.compact").map((call) => call.params)).toEqual([
      { threadId: "t1", instructions: "keep the API decisions" },
    ]);
  });

  // spec: UI-910, UI-911
  test("without words it sends no focus; a result without a size still says it compacted", async () => {
    const test = setup();
    test.client.answers.set("thread.compact", () => ({ summary: "", firstKeptEntryId: "", tokensBefore: 0 }));
    act(() => {
      test.host.commands.run("thread.compact", ["  "]);
    });
    await waitFor(() => expect(successes(test.host)).toEqual(["Compacted the context"]));
    expect(test.client.callsTo("thread.compact").map((call) => call.params)).toEqual([{ threadId: "t1" }]);
  });

  // spec: UI-910
  test("pi has no compaction modes: every word, omp's mode names too, is the summary's focus", async () => {
    const test = setup();
    test.client.answers.set("thread.compact", () => ({ summary: "", firstKeptEntryId: "", tokensBefore: 10 }));
    act(() => {
      test.host.commands.run("compact", ["snapcompact", "the", "plan"]);
    });
    await waitFor(() => expect(successes(test.host)).toEqual(["Compacted the context (it held 10 tokens)"]));
    expect(test.client.callsTo("thread.compact").map((call) => call.params)).toEqual([
      { threadId: "t1", instructions: "snapcompact the plan" },
    ]);
    expect(test.client.callsTo("thread.prompt")).toEqual([]);
    // The `:` line completes no mode.
    expect(test.host.commands.resolve("compact")?.args?.([]) ?? []).toEqual([]);
  });

  // spec: UI-910
  test("is refused while the thread works, without calling omp", () => {
    const test = setup(thread("t1", "checkout", "w1", { settled: false }));
    act(() => {
      test.host.commands.run("compact", []);
    });
    expect(test.host.window.get(ERRORS).map(({ text }) => text)).toEqual([
      "The thread is working: compact it once its turn ends (Abort ends it now)",
    ]);
    expect(test.client.callsTo("thread.compact")).toEqual([]);
    expect(successes(test.host)).toEqual([]);
  });

  // spec: UI-911
  test("pi's refusal is an error toast", async () => {
    const test = setup();
    act(() => {
      test.host.commands.run("compact", []);
    });
    const [call] = test.client.callsTo("thread.compact");
    call?.reject(new CallError({ kind: "daemon", error: { code: "internal", message: "the model is overloaded" } }));
    await waitFor(() =>
      expect(test.host.window.get(ERRORS).map(({ text }) => text)).toEqual(["the model is overloaded (internal)"]),
    );
    expect(successes(test.host)).toEqual([]);
  });

  // spec: UI-1054
  test("nothing to compact is a neutral toast saying it was skipped, no error", async () => {
    const test = setup();
    act(() => {
      test.host.commands.run("compact", []);
    });
    const [call] = test.client.callsTo("thread.compact");
    call?.reject(
      new CallError({
        kind: "daemon",
        error: { code: "internal", message: "Nothing to compact (session too small)" },
      }),
    );
    await waitFor(() =>
      expect(successes(test.host)).toEqual(["Compaction skipped: Nothing to compact (session too small)"]),
    );
    expect(screen.getByTestId("success").dataset.tone).toBe("info");
    expect(test.host.window.get(ERRORS)).toEqual([]);
  });

  // spec: UI-910
  test("is a command of a selected unarchived thread without a default key", () => {
    const test = setup();
    const command = test.host.commands.list().find((entry) => entry.id === "thread.compact");
    expect(command?.aliases).toEqual(["compact"]);
    expect(DEFAULT_BINDINGS.filter((binding) => binding.command === "thread.compact")).toEqual([]);
    act(() =>
      test.client.index({
        workspaces: [workspace("w1")],
        threads: [thread("t1", "checkout", "w1", { archivedAt: 5 })],
      }),
    );
    test.flush();
    expect(test.host.commands.resolve("compact")).toBeUndefined();
    act(() => test.host.window.set(SELECTED_THREAD, undefined));
    expect(test.host.commands.resolve("compact")).toBeUndefined();
  });
});
