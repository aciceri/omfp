/** `:import-workspace` and `:import-settings`: the old omfp's workspaces and settings, through the daemon. */

import { afterEach, describe, expect, test } from "bun:test";
import { METHODS } from "@omfp/protocol";
import { act, cleanup, waitFor } from "@testing-library/react";
import { Frame } from "../../src/frame/frame.tsx";
import { currentWorkspaceId, ERRORS, SUCCESSES, type WidgetComponent } from "../../src/sdk/index.ts";
import type { WidgetRegistry } from "../../src/view/resolve.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { ManualTimers, renderWithHost, type TestHost, testHost } from "../support/host.tsx";

afterEach(() => {
  cleanup();
  document.head.innerHTML = "";
});

const stub =
  (name: string): WidgetComponent =>
  () => <p>{name}</p>;

const registry: WidgetRegistry = new Map<string, WidgetComponent>(
  ["header", "chat", "workspace", "changes", "background"].map((name) => [`omfp:${name}`, stub(name)]),
);

function setup(methods: readonly string[] = METHODS): TestHost {
  const base = testHost(undefined, {
    importer: () => new Promise<unknown>(() => {}),
    reportTimers: new ManualTimers(),
    noticeTimers: new ManualTimers(),
  });
  base.client.answers.set("widgets.report", () => ({}));
  const test = renderWithHost(<Frame registry={registry} now={() => 0} />, base);
  test.client.connected(methods);
  test.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "checkout", "w1")] });
  test.flush();
  return test;
}

function run(test: TestHost, line: string): boolean {
  const [name = "", ...args] = line.split(" ");
  let ran = false;
  act(() => {
    ran = test.host.commands.run(name, args);
  });
  return ran;
}

const texts = (test: TestHost, key: typeof SUCCESSES | typeof ERRORS) =>
  test.host.window.get(key).map(({ text }) => text);

describe("importing the old omfp", () => {
  // spec: UI-1040
  test("`:import-workspace <folder>` imports it, opens a draft in the new workspace and says what it skipped", async () => {
    const test = setup();
    test.client.answers.set("workspaces.import", () => ({
      workspace: workspace("w9"),
      imported: ["link repo/ → /old/repo", "job nightly (schedule, disabled)"],
      skipped: [".omfp/data/ (the old daemon's state)"],
    }));
    expect(run(test, "import-workspace /old/my ws")).toBe(true);
    expect(test.client.callsTo("workspaces.import").map((call) => call.params)).toEqual([{ path: "/old/my ws" }]);
    await waitFor(() => expect(currentWorkspaceId(test.host)).toBe("w9"));
    expect(texts(test, SUCCESSES)).toEqual([
      "Imported workspace w9: 2 items; skipped .omfp/data/ (the old daemon's state)",
    ]);
  });

  // spec: UI-1040
  test("`:import-workspace` without a folder says how to use it and calls nothing", () => {
    const test = setup();
    run(test, "import-workspace");
    expect(test.client.callsTo("workspaces.import")).toEqual([]);
    expect(texts(test, ERRORS)).toEqual(["Usage: :import-workspace <folder of an old omfp workspace>"]);
  });

  // spec: UI-1041
  test("`:import-settings` imports the old settings and says what it left", async () => {
    const test = setup();
    test.client.answers.set("settings.import", () => ({
      imported: ['[ui] theme = "matugen"', "theme.css"],
      skipped: ["[daemon] (the old daemon's own)"],
    }));
    expect(run(test, "import-settings")).toBe(true);
    expect(test.client.callsTo("settings.import").map((call) => call.params)).toEqual([{}]);
    await waitFor(() =>
      expect(texts(test, SUCCESSES)).toEqual([
        "Imported 2 settings of the old omfp; skipped [daemon] (the old daemon's own)",
      ]),
    );
  });

  // spec: UI-1040, UI-1041
  test("a daemon without the import methods offers neither command", () => {
    const test = setup(METHODS.filter((method) => method !== "workspaces.import" && method !== "settings.import"));
    expect(run(test, "import-workspace /old/ws")).toBe(false);
    expect(run(test, "import-settings")).toBe(false);
    expect(test.client.callsTo("workspaces.import")).toEqual([]);
  });
});
