/**
 * L4: a window opened on a workspace's view shows that view first, never the views standing in before it (UI-223); a
 * view's app shows that view alone and offers no app of itself (UI-1008..UI-1010).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, screen } from "@testing-library/react";
import { ViewAppCommand } from "../../src/frame/view-app.tsx";
import { SELECTED_THREAD, type WidgetComponent } from "../../src/sdk/index.ts";
import { applyLaunch, openApp } from "../../src/sdk/launch.ts";
import type { WidgetRegistry } from "../../src/view/resolve.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { Frame } from "../support/flavor-frame.tsx";
import { ManualTimers, renderWithHost, testHost } from "../support/host.tsx";
import { installResizeObserver, resize } from "../support/resize.ts";

let restore = () => {};
beforeEach(() => {
  restore = installResizeObserver();
});
afterEach(() => {
  cleanup();
  restore();
});

const stub =
  (name: string): WidgetComponent =>
  () => <p data-testid={`stub-${name}`}>{name}</p>;

const registry: WidgetRegistry = new Map<string, WidgetComponent>([
  ["omfp:header", stub("header")],
  ["omfp:chat", stub("chat")],
  ["omfp:workspace", stub("workspace")],
]);

const MANIFEST = {
  default: "chat",
  views: {
    chat: { title: "Chat", layout: ["tabs", { id: "main" }, "omfp:chat"] },
    web: { title: "Web", layout: ["tabs", { id: "main" }, "omfp:header"] },
  },
};

const launching = () => screen.getByTestId("app").dataset.launching !== undefined;
const shownView = () => screen.queryAllByTestId("view").map((view) => view.dataset.view);

describe("a window opened on a workspace's view", () => {
  // spec: UI-223
  test("hides its shell until it shows the view named, then shows it at once", () => {
    const base = testHost(undefined, {
      importer: () => new Promise<unknown>(() => {}),
      reportTimers: new ManualTimers(),
      noticeTimers: new ManualTimers(),
    });
    base.client.answers.set("widgets.report", () => ({}));
    applyLaunch(base.host, { workspace: "w1", view: "web" });
    const test = renderWithHost(<Frame registry={registry} now={() => 0} />, base);
    test.flush();
    expect(launching()).toBe(true);
    test.client.connected();
    test.client.index({ workspaces: [workspace("w1")] });
    test.flush();
    // The draft thread is open, but its workspace's views have not arrived: the built-in view stands in, hidden.
    expect(launching()).toBe(true);
    test.client.views("w1", { manifest: MANIFEST });
    test.flush();
    expect([launching(), ...shownView()]).toEqual([false, "web"]);
    // Once only: switching views later never hides the shell.
    act(() => {
      test.host.commands.run("view.switch", ["chat"]);
    });
    expect([launching(), ...shownView()]).toEqual([false, "chat"]);
  });
});

describe("a view's app", () => {
  /**
   * A window opened as the app of `w1`'s view `web` (`full`: its full app; `false`: on that view as usual) at `width`
   * px.
   */
  function open(app: boolean | "full", width: number) {
    const base = testHost(undefined, {
      importer: () => new Promise<unknown>(() => {}),
      reportTimers: new ManualTimers(),
      noticeTimers: new ManualTimers(),
    });
    base.client.answers.set("widgets.report", () => ({}));
    if (app === false) {
      applyLaunch(base.host, { workspace: "w1", view: "web" });
    } else {
      openApp(
        base.host,
        app === "full" ? { workspace: "w1", view: "web", full: true } : { workspace: "w1", view: "web" },
      );
    }
    const test = renderWithHost(<Frame registry={registry} now={() => 0} />, base);
    test.client.connected();
    test.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "One", "w1")] });
    test.client.views("w1", { manifest: MANIFEST });
    test.flush();
    resize(screen.getByTestId("app"), width);
    return test;
  }

  const chrome = () =>
    ["left-column", "left-strip", "mode-views", "mode-view-pick", "mode-thread-title"].map(
      (id) => screen.queryAllByTestId(id).length,
    );
  const areas = () => screen.queryAllByTestId("area-button").map((button) => button.dataset.area);

  // spec: UI-1008, UI-1009, UI-1021
  test("opens on its view alone, wide, narrow or on a phone: no threads, no view tabs; a full app keeps them", () => {
    const seen: unknown[] = [];
    for (const app of [false, true, "full"] as const) {
      for (const width of [1400, 900, 390]) {
        const test = open(app, width);
        const shown = shownView();
        // A thread selected later (`:next`, a notice) shows no thread in the app's mode line either.
        act(() => test.host.window.set(SELECTED_THREAD, "t1"));
        seen.push([app, width, ...shown, ...chrome(), areas()]);
        cleanup();
      }
    }
    expect(seen).toEqual([
      // An ordinary window, for comparison.
      [false, 1400, "web", 1, 0, 1, 0, 1, []],
      [false, 900, "web", 1, 1, 1, 0, 1, []],
      [false, 390, "web", 1, 0, 0, 1, 1, ["threads", "chat"]],
      [true, 1400, "web", 0, 0, 0, 0, 0, []],
      [true, 900, "web", 0, 0, 0, 0, 0, []],
      [true, 390, "web", 0, 0, 0, 0, 0, ["chat"]],
      ["full", 1400, "web", 1, 0, 1, 0, 1, []],
      ["full", 900, "web", 1, 1, 1, 0, 1, []],
      ["full", 390, "web", 1, 0, 0, 1, 1, ["threads", "chat"]],
    ]);
  });

  // spec: UI-1010, UI-1021
  test("`:app` and `:app-full` take an ordinary window to its view's apps, named after the view; an app offers none", () => {
    const paths: string[] = [];
    const run = (app: boolean | "full", command: string) => {
      const base = testHost();
      if (app === false) {
        applyLaunch(base.host, { workspace: "w1", view: "web" });
      } else {
        openApp(
          base.host,
          app === "full" ? { workspace: "w1", view: "web", full: true } : { workspace: "w1", view: "web" },
        );
      }
      const test = renderWithHost(
        <ViewAppCommand view={{ id: "web", title: "Web pages" }} navigate={(path) => paths.push(path)} />,
        base,
      );
      test.client.connected();
      test.client.index({ workspaces: [workspace("w1")] });
      test.flush();
      const ran = test.host.commands.run(command);
      cleanup();
      return ran;
    };
    const ran = (["app", "app-full"] as const).flatMap((command) =>
      ([false, true, "full"] as const).map((app) => run(app, command)),
    );
    expect([ran, paths]).toEqual([
      [true, false, false, true, false, false],
      ["/app/w1/web?name=Web+pages", "/app/w1/web?name=Web+pages&full=1"],
    ]);
  });
});
