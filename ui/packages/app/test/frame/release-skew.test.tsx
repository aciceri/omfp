/**
 * L4 tests of release skew between an open window and the daemon (UI-2190): an outdated window (or one reconnecting
 * across a daemon restart before `index` confirms the new release) keeps its already-loaded init registrations and
 * rendered module widgets without starting doomed imports against an older import map.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { CallMethod } from "@omfp/client";
import { METHODS, type ReportWidgetsParams, type WidgetInfo } from "@omfp/protocol";
import { act, cleanup, screen } from "@testing-library/react";
import { initUrl } from "../../src/frame/init.tsx";
import type { Updates } from "../../src/frame/updates.ts";
import { type InitApi, SELECTED_THREAD, type WidgetComponent } from "../../src/sdk/index.ts";
import type { WidgetRegistry } from "../../src/view/resolve.ts";
import { SourceSlot } from "../../src/view/slot.tsx";
import { thread, workspace } from "../support/fixtures.ts";
import { Frame } from "../support/flavor-frame.tsx";
import { type FakeClient, ManualTimers, renderWithHost, type TestHost, testHost } from "../support/host.tsx";

afterEach(() => {
  cleanup();
  document.head.innerHTML = "";
});

const stub =
  (name: string): WidgetComponent =>
  () => <span data-testid={`builtin-${name}`}>{name}</span>;

const registry: WidgetRegistry = new Map<string, WidgetComponent>([
  ["omfp:header", stub("header")],
  ["omfp:chat", stub("chat")],
  ["omfp:workspace", stub("workspace")],
  ["omfp:changes", stub("changes")],
  [
    "omfp:card-host",
    () => (
      <SourceSlot
        code='import { focusComposer } from "omfp/sdk"; export default () => null;'
        props={{}}
        path="card/c1"
        workspaceId="w1"
      />
    ),
  ],
]);

function fakeUpdates(mark: string, more: Partial<Updates> = {}): Updates {
  return {
    mark,
    previous: false,
    arrived: true,
    hidden: () => false,
    onVisibility: () => () => {},
    reload: async () => {},
    ...more,
  };
}

function connectWithBase(client: FakeClient, widgetBase: string): void {
  client.model.setConnection({
    kind: "connected",
    hello: {
      protocol: 1,
      daemon: "0.1.0",
      omp: "pi 1.11.0",
      warnings: [],
      widgetBase,
      fileBase: "/files/test",
      methods: [...METHODS],
      connection: 1,
    },
  });
  client.notify();
}

function disconnect(client: FakeClient): void {
  client.model.connectionLost();
  client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 500, error: "closed" });
  client.notify();
}

function userWidget(name: string, version: string): WidgetInfo {
  return { name, source: "user", entry: "index.tsx", version };
}

async function settled(test: TestHost): Promise<void> {
  await act(async () => {
    await test.host.init.settled();
  });
  test.flush();
}

describe("outdated window module skew", () => {
  // spec: UI-2190
  test("a daemon restart onto a newer release keeps already-loaded init and widgets intact without starting doomed imports", async () => {
    const imported: string[] = [];
    let cleanups = 0;
    const modules = new Map<string, () => Promise<unknown>>([
      [
        initUrl("/widgets/b1", "user", "u1"),
        async () => ({
          default: (omfp: InitApi) => {
            omfp.command({ id: "voice.dictate", title: "Dictate", run: () => {} });
            omfp.onCleanup(() => {
              cleanups += 1;
            });
          },
        }),
      ],
      [
        initUrl("/widgets/b1", "w1", "v1"),
        async () => ({
          default: (omfp: InitApi) => {
            omfp.command({ id: "ws.action", title: "Workspace action", run: () => {} });
          },
        }),
      ],
      [
        "/widgets/b1/user/custom/w1/index.tsx",
        async () => ({ default: () => <span data-testid="custom-widget">custom v1</span> }),
      ],
      [
        initUrl("/widgets/b2", "user", "u3"),
        async () => ({
          default: (omfp: InitApi) => {
            omfp.command({ id: "voice.dictate.v3", title: "Dictate v3", run: () => {} });
          },
        }),
      ],
      [
        initUrl("/widgets/b2", "w1", "v1"),
        async () => ({
          default: (omfp: InitApi) => {
            omfp.command({ id: "ws.action", title: "Workspace action", run: () => {} });
          },
        }),
      ],
      [
        "/widgets/b2/user/custom/w3/index.tsx",
        async () => ({ default: () => <span data-testid="custom-widget">custom v3</span> }),
      ],
    ]);

    const timers = new ManualTimers();
    const base = testHost(undefined, {
      reportTimers: timers,
      importer: async (url) => {
        imported.push(url);
        const entry = modules.get(url);
        if (entry !== undefined) return entry();
        throw new SyntaxError("The requested module 'omfp/sdk' does not provide an export named 'focusComposer'");
      },
    });
    for (const method of ["widgets.report"] as const satisfies readonly CallMethod[]) {
      base.client.answers.set(method, () => ({}));
    }

    const test = renderWithHost(<Frame registry={registry} updates={fakeUpdates("aa")} now={() => 0} />, base);
    act(() => connectWithBase(test.client, "/widgets/b1"));
    test.client.index({
      workspaces: [workspace("w1")],
      threads: [thread("t1", "checkout", "w1")],
      init: "u1",
      widgets: [userWidget("custom", "w1")],
      release: { web: "aa", pending: null },
    });
    act(() => test.host.window.set(SELECTED_THREAD, "t1"));
    test.client.views("w1", {
      init: "v1",
      manifest: { default: "main", views: { main: { title: "Main", layout: "custom" } } },
    });
    test.flush();
    await settled(test);
    await screen.findByTestId("custom-widget");
    expect(screen.getByTestId("custom-widget").textContent).toBe("custom v1");
    expect(test.host.commands.resolve("voice.dictate")).toBeDefined();
    expect(test.host.commands.resolve("ws.action")).toBeDefined();
    expect(screen.queryAllByTestId("init-error")).toHaveLength(0);
    expect(screen.queryAllByTestId("widget-error")).toHaveLength(0);
    const beforeRestart = [...imported];

    // Daemon restarts: disconnect, then `system.hello` completes with the new widgetBase BEFORE `index` syncs.
    act(() => disconnect(test.client));
    test.flush();
    act(() => connectWithBase(test.client, "/widgets/b2"));
    test.flush();
    await settled(test);
    // Must not fetch from `/widgets/b2` before `index` confirms whether the daemon serves the same bundle.
    expect(imported).toEqual(beforeRestart);
    expect(cleanups).toBe(0);

    // `index` snapshot arrives confirming a newer release `"bb"` with updated init and widget hashes.
    test.client.index({
      workspaces: [workspace("w1")],
      threads: [thread("t1", "checkout", "w1")],
      init: "u2",
      widgets: [userWidget("custom", "w2")],
      release: { web: "bb", pending: null },
    });
    test.flush();
    await settled(test);

    expect(screen.getByTestId("update-notice").textContent).toContain("omfp was updated.");
    expect(imported).toEqual(beforeRestart);
    expect(cleanups).toBe(0);
    expect(test.host.commands.resolve("voice.dictate")).toBeDefined();
    expect(test.host.commands.resolve("ws.action")).toBeDefined();
    expect(screen.getByTestId("custom-widget").textContent).toBe("custom v1");
    expect(screen.queryAllByTestId("init-error")).toHaveLength(0);
    expect(screen.queryAllByTestId("widget-error")).toHaveLength(0);
    timers.run();
    const reportedErrors = test.client
      .callsTo("widgets.report")
      .flatMap((call) => (call.params as ReportWidgetsParams).fileErrors ?? []);
    expect(reportedErrors).toEqual([]);

    // If the daemon rolls back to `"aa"` (e.g. `releases.undo`), live imports resume cleanly.
    test.client.indexEvents(
      { kind: "init_changed", init: "u3" },
      { kind: "widgets_changed", widgets: [userWidget("custom", "w3")] },
      { kind: "release_changed", release: { web: "aa", pending: null } },
    );
    test.flush();
    await settled(test);
    await screen.findByText("custom v3");
    expect(screen.queryByTestId("update-notice")).toBeNull();
    expect(test.host.commands.resolve("voice.dictate.v3")).toBeDefined();
    expect(screen.queryAllByTestId("init-error")).toHaveLength(0);
    expect(screen.queryAllByTestId("widget-error")).toHaveLength(0);
  });

  // spec: UI-2190
  test("an outdated page opened fresh (such as /?previous) falls back to built-ins for overridden widgets and starts no live imports", async () => {
    const imported: string[] = [];
    const base = testHost(undefined, {
      importer: async (url) => {
        imported.push(url);
        throw new SyntaxError("The requested module 'omfp/sdk' does not provide an export named 'focusComposer'");
      },
    });
    base.client.answers.set("widgets.report", () => ({}));

    const test = renderWithHost(
      <Frame registry={registry} updates={fakeUpdates("aa", { previous: true })} now={() => 0} />,
      base,
    );
    act(() => connectWithBase(test.client, "/widgets/b2"));
    test.client.index({
      workspaces: [workspace("w1")],
      threads: [thread("t1", "checkout", "w1")],
      init: "u2",
      widgets: [userWidget("header", "h2"), userWidget("custom", "c2")],
      release: { web: "bb", pending: null },
    });
    act(() => test.host.window.set(SELECTED_THREAD, "t1"));
    test.client.views("w1", {
      init: "v2",
      manifest: {
        default: "main",
        views: { main: { title: "Main", layout: ["col", {}, "omfp:header", "custom"] } },
      },
    });
    test.flush();
    await settled(test);

    expect(imported).toEqual([]);
    expect(screen.getByTestId("update-notice").textContent).toContain("This is omfp before the last update.");
    expect(screen.getByTestId("builtin-header")).toBeDefined();
    expect(screen.getByTestId("widget-loading")).toBeDefined();
    expect(screen.queryAllByTestId("init-error")).toHaveLength(0);
    expect(screen.queryAllByTestId("widget-error")).toHaveLength(0);
  });

  // spec: UI-2190
  test("in-flight init and widget imports that fail after a web-only release swap are suppressed and retry if undone", async () => {
    const pending = new Map<string, ReturnType<typeof Promise.withResolvers<unknown>>>();
    const imported: string[] = [];
    const base = testHost(undefined, {
      importer: (url) => {
        imported.push(url);
        if (url === "/widgets/b1/user/custom/w1/index.tsx") {
          return Promise.resolve({ default: () => <span data-testid="custom-widget">custom v1</span> });
        }
        if (url === initUrl("/widgets/b1", "user", "u1")) {
          return Promise.resolve({ default: () => {} });
        }
        const deferred = Promise.withResolvers<unknown>();
        pending.set(url, deferred);
        return deferred.promise;
      },
    });
    base.client.answers.set("widgets.report", () => ({}));

    const test = renderWithHost(<Frame registry={registry} updates={fakeUpdates("aa")} now={() => 0} />, base);
    act(() => connectWithBase(test.client, "/widgets/b1"));
    test.client.index({
      workspaces: [workspace("w1")],
      threads: [thread("t1", "checkout", "w1")],
      init: "u1",
      widgets: [userWidget("custom", "w1")],
      release: { web: "aa", pending: null },
    });
    act(() => test.host.window.set(SELECTED_THREAD, "t1"));
    test.client.views("w1", {
      manifest: { default: "main", views: { main: { title: "Main", layout: "custom" } } },
    });
    test.flush();
    await settled(test);
    await screen.findByText("custom v1");

    // Start importing updated u2 (which lists a window module entry, like flavor's voice/window/index.tsx) and w2
    // while release still reports "aa".
    const u2Url = initUrl("/widgets/b1", "user", "u2");
    const voiceUrl = "/widgets/b1/user/.window/u2/voice/window/index.tsx";
    const w2Url = "/widgets/b1/user/custom/w2/index.tsx";
    await act(async () => {
      test.client.indexEvents(
        { kind: "init_changed", init: "u2" },
        { kind: "widgets_changed", widgets: [userWidget("custom", "w2")] },
      );
      test.flush();
    });
    expect(pending.has(u2Url)).toBe(true);
    expect(pending.has(w2Url)).toBe(true);

    // Resolve the scope manifest so the voice window module entry itself is in flight.
    await act(async () => {
      pending.get(u2Url)?.resolve({ windowModules: [{ file: "voice/window/index.tsx", url: voiceUrl }] });
    });
    expect(pending.has(voiceUrl)).toBe(true);

    // Before they settle, the daemon swaps to "bb" and both imports reject with an SDK export mismatch.
    await act(async () => {
      test.client.indexEvents({ kind: "release_changed", release: { web: "bb", pending: null } });
      pending
        .get(voiceUrl)
        ?.reject(new SyntaxError("The requested module 'omfp/sdk' does not provide an export named 'focusComposer'"));
      pending
        .get(w2Url)
        ?.reject(new SyntaxError("The requested module 'omfp/sdk' does not provide an export named 'focusComposer'"));
    });
    test.flush();
    await settled(test);

    expect(screen.queryAllByTestId("init-error")).toHaveLength(0);
    expect(screen.queryAllByTestId("widget-error")).toHaveLength(0);
    expect(screen.getByTestId("custom-widget").textContent).toBe("custom v1");

    // Undo back to "aa": both retry cleanly and succeed.
    await act(async () => {
      test.client.indexEvents({ kind: "release_changed", release: { web: "aa", pending: null } });
      test.flush();
    });
    await act(async () => {
      pending.get(u2Url)?.resolve({ windowModules: [{ file: "voice/window/index.tsx", url: voiceUrl }] });
    });
    await act(async () => {
      pending.get(`${voiceUrl}?retry=1`)?.resolve({ default: () => {} });
      pending.get(`${w2Url}?retry=1`)?.resolve({ default: () => <span data-testid="custom-widget">custom v2</span> });
    });
    test.flush();
    await settled(test);
    expect(screen.getByTestId("custom-widget").textContent).toBe("custom v2");
    expect(screen.queryAllByTestId("init-error")).toHaveLength(0);
    expect(screen.queryAllByTestId("widget-error")).toHaveLength(0);
  });

  // spec: UI-2190
  test("card source compilation waits while the window is outdated and compiles once releases match", async () => {
    const base = testHost(undefined, {
      importer: async () => ({ default: () => <span data-testid="compiled-card">card ok</span> }),
    });
    base.client.answers.set("widgets.report", () => ({}));
    base.client.answers.set("widgets.compile", () => ({ module: "export default () => null;" }));

    const test = renderWithHost(<Frame registry={registry} updates={fakeUpdates("aa")} now={() => 0} />, base);
    act(() => connectWithBase(test.client, "/widgets/b1"));
    test.client.index({
      workspaces: [workspace("w1")],
      threads: [thread("t1", "checkout", "w1")],
      release: { web: "bb", pending: null },
    });
    act(() => test.host.window.set(SELECTED_THREAD, "t1"));
    test.client.views("w1", {
      manifest: { default: "main", views: { main: { title: "Main", layout: "omfp:card-host" } } },
    });
    test.flush();

    expect(test.client.callsTo("widgets.compile")).toHaveLength(0);
    expect(screen.getByTestId("widget-loading")).toBeDefined();

    test.client.indexEvents({ kind: "release_changed", release: { web: "aa", pending: null } });
    test.flush();
    await screen.findByTestId("compiled-card");
    expect(test.client.callsTo("widgets.compile")).toHaveLength(1);
  });

  // spec: UI-2190
  test("reconnecting to a restarted daemon on the same release resumes live imports once index is live", async () => {
    const imported: string[] = [];
    const base = testHost(undefined, {
      importer: async (url) => {
        imported.push(url);
        return { default: () => {} };
      },
    });
    base.client.answers.set("widgets.report", () => ({}));

    const test = renderWithHost(<Frame registry={registry} updates={fakeUpdates("aa")} now={() => 0} />, base);
    act(() => connectWithBase(test.client, "/widgets/b1"));
    test.client.index({
      workspaces: [workspace("w1")],
      threads: [thread("t1", "checkout", "w1")],
      init: "u1",
      release: { web: "aa", pending: null },
    });
    test.flush();
    await settled(test);
    expect(imported).toEqual([initUrl("/widgets/b1", "user", "u1")]);

    act(() => disconnect(test.client));
    test.flush();
    act(() => connectWithBase(test.client, "/widgets/b2"));
    test.flush();
    await settled(test);
    // Still waiting for `index` snapshot to confirm the restarted daemon's release mark.
    expect(imported).toEqual([initUrl("/widgets/b1", "user", "u1")]);

    test.client.index({
      workspaces: [workspace("w1")],
      threads: [thread("t1", "checkout", "w1")],
      init: "u1",
      release: { web: "aa", pending: null },
    });
    test.flush();
    await settled(test);
    expect(imported).toEqual([initUrl("/widgets/b1", "user", "u1"), initUrl("/widgets/b2", "user", "u1")]);
  });
});
