/**
 * L4: the notifications the daemon sends the window: an agent's `agents.notify` (UI-215, DMN-125) and `notify` window
 * requests (UI-936, UI-1019), and presses of notifications the service worker reports (UI-1020), over a fake client.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, screen } from "@testing-library/react";
import { Frame, type FrameProps } from "../../src/frame/frame.tsx";
import { StandaloneCommandLine } from "../../src/frame/mode-line.tsx";
import type { NotificationPort } from "../../src/frame/notifications.ts";
import { Notifier } from "../../src/frame/notifier.tsx";
import { FOCUS_COMPOSER, NOTICES, type Notice, SELECTED_THREAD, type WidgetComponent } from "../../src/sdk/index.ts";
import { WORKSPACE_APP } from "../../src/sdk/keys.ts";
import { leadsElsewhere } from "../../src/sdk/notify.ts";
import type { WidgetRegistry } from "../../src/view/resolve.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { ManualTimers, renderWithHost, testHost } from "../support/host.tsx";

afterEach(() => {
  cleanup();
  document.head.innerHTML = "";
});

const stub =
  (name: string): WidgetComponent =>
  () => <p data-testid={`stub-${name}`}>{name}</p>;

const registry: WidgetRegistry = new Map<string, WidgetComponent>([
  ["omfp:header", stub("header")],
  ["omfp:chat", stub("chat")],
  ["omfp:workspace", stub("workspace")],
]);

/** A frame on connection 1 (the fake `system.hello`) with `t1` selected and both threads followed; notices' urls go
 * to `navigated`. */
function setup(props: FrameProps, navigated: string[] = []) {
  const base = testHost(undefined, {
    importer: () => new Promise<unknown>(() => {}),
    reportTimers: new ManualTimers(),
    noticeTimers: new ManualTimers(),
    navigate: (url) => navigated.push(url),
  });
  base.client.answers.set("widgets.report", () => ({}));
  const test = renderWithHost(<Frame registry={registry} now={() => 0} {...props} />, base);
  test.client.connected();
  test.client.index({
    workspaces: [workspace("w1")],
    threads: [thread("t1", "checkout", "w1"), thread("t2", "flaky", "w1")],
  });
  act(() => test.host.window.set(SELECTED_THREAD, "t1"));
  test.client.thread("t1", []);
  test.client.thread("t2", []);
  test.flush();
  return test;
}

/** The mode-line notice as `[tone, thread, text]`, or `undefined` without one. */
function modeNotice(): [string | undefined, string | undefined, string | null] | undefined {
  const notice = screen.queryByTestId("mode-notice");
  return notice === null ? undefined : [notice.dataset.tone, notice.dataset.thread, notice.textContent];
}

function grantedPort(shown: Array<{ notice: Notice; click: () => void }>): NotificationPort {
  return {
    permission: () => "granted",
    requestPermission: async () => "granted",
    show: (notice, click) => shown.push({ notice, click }),
  };
}

describe("notifications the agent sends", () => {
  // spec: UI-215, PRT-065, UI-937
  test("with focus, the addressed window shows an agent notification once; clicking opens its thread", () => {
    const shown: Array<{ notice: Notice; click: () => void }> = [];
    const test = setup({ notifications: grantedPort(shown), hasFocus: () => true });

    test.client.threadEvents("t2", { kind: "notify", id: "n1", connection: 2, title: "Tests", body: "All green" });
    test.flush();
    expect(modeNotice()).toBeUndefined();

    const request = { kind: "notify", id: "n2", connection: 1, title: "Tests", body: "All green" } as const;
    test.client.threadEvents("t2", request);
    test.flush();
    expect(modeNotice()?.slice(0, 2)).toEqual(["info", "t2"]);
    expect(screen.getByTestId("mode-notice").textContent).toContain("All green");
    expect(shown.length).toBe(0);
    expect(screen.getByTestId("live-region").textContent).toBe("flaky: Tests All green");

    // The thread's snapshot still carries the request (followed again, a resync): it is not shown twice.
    test.client.thread("t2", [request]);
    test.flush();
    expect(test.host.window.get(NOTICES).length).toBe(1);

    act(() => {
      screen.getByTestId("mode-notice").click();
    });
    expect(test.host.window.get(SELECTED_THREAD)).toBe("t2");
    expect(modeNotice()).toBeUndefined();
  });

  // spec: UI-215
  test("on the thread the user is on, with focus, the agent's notification still shows in the mode line", () => {
    const shown: Array<{ notice: Notice; click: () => void }> = [];
    const test = setup({ notifications: grantedPort(shown), hasFocus: () => true });

    // A thread change on the selected thread stays silent (UI-192)…
    test.client.indexEvents({
      kind: "thread_upserted",
      thread: thread("t1", "checkout", "w1", { needsAttention: true }),
    });
    test.flush();
    expect(modeNotice()).toBeUndefined();

    // …but the agent asked explicitly.
    test.client.threadEvents("t1", { kind: "notify", id: "n1", connection: 1, title: "Deploy", body: "Needs your OK" });
    test.flush();
    expect(modeNotice()?.slice(0, 2)).toEqual(["info", "t1"]);
    expect(screen.getByTestId("mode-notice").textContent).toContain("Needs your OK");
    expect(shown.length).toBe(0);
  });

  // spec: UI-215, UI-096
  test("without focus it is a system notification whose click focuses the window on the thread", () => {
    const shown: Array<{ notice: Notice; click: () => void }> = [];
    let focusedWindow = 0;
    const test = setup({
      notifications: grantedPort(shown),
      hasFocus: () => false,
      focusWindow: () => {
        focusedWindow += 1;
      },
    });

    test.client.threadEvents("t2", { kind: "notify", id: "n1", connection: 1, title: "Tests", body: "All green" });
    test.flush();
    expect(shown.map(({ notice }) => [notice.title, notice.body, notice.threadId, notice.tone])).toEqual([
      ["flaky: Tests", "All green", "t2", "info"],
    ]);
    expect(modeNotice()).toBeUndefined();

    act(() => shown[0]?.click());
    expect(focusedWindow).toBe(1);
    expect(test.host.window.get(SELECTED_THREAD)).toBe("t2");
  });

  // spec: UI-936, UI-937, DMN-375
  test("a notify window request about a thread the window does not follow names it; a click selects it", () => {
    const shown: Array<{ notice: Notice; click: () => void }> = [];
    const test = setup({ notifications: grantedPort(shown), hasFocus: () => true });
    test.client.index({
      workspaces: [workspace("w1"), workspace("w2")],
      threads: [thread("t1", "checkout", "w1"), thread("t2", "flaky", "w1"), thread("t3", "deploy", "w2")],
    });
    test.flush();

    act(() =>
      test.client.windowRequest({
        type: "window_request",
        id: "w1",
        request: { kind: "notify", threadId: "t3", title: "SSH key", body: "Load it, please" },
      }),
    );
    test.flush();
    expect(modeNotice()?.slice(0, 2)).toEqual(["info", "t3"]);
    expect(screen.getByTestId("live-region").textContent).toBe("deploy: SSH key Load it, please");
    expect(shown.length).toBe(0);

    act(() => {
      screen.getByTestId("mode-notice").click();
    });
    expect(test.host.window.get(SELECTED_THREAD)).toBe("t3");
  });

  // spec: UI-1019, UI-936
  test("a notify window request without a thread is a plain notice; opening it goes to its url", () => {
    const shown: Array<{ notice: Notice; click: () => void }> = [];
    const navigated: string[] = [];
    let focused = true;
    const test = setup({ notifications: grantedPort(shown), hasFocus: () => focused }, navigated);
    const request = (id: string, title: string, extra: object) =>
      act(() =>
        test.client.windowRequest({
          type: "window_request",
          id,
          request: { kind: "notify", title, body: "3 new", ...extra },
        }),
      );

    request("w1", "Messages", { url: "/app/Home/messages", tag: "inbox" });
    test.flush();
    expect(modeNotice()?.slice(0, 2)).toEqual(["info", undefined]);
    expect(screen.getByTestId("live-region").textContent).toBe("Messages 3 new");
    // A newer notice with the same tag replaces it.
    request("w2", "Messages again", { url: "/app/Home/messages", tag: "inbox" });
    test.flush();
    expect(test.host.window.get(NOTICES).map((notice) => [notice.title, notice.url, notice.tag])).toEqual([
      ["Messages again", "/app/Home/messages", "inbox"],
    ]);
    act(() => {
      screen.getByTestId("mode-notice").click();
    });
    expect(navigated).toEqual(["/app/Home/messages"]);
    expect(test.host.window.get(SELECTED_THREAD)).toBe("t1");

    focused = false;
    request("w3", "Deploy", { url: "/app/Ops/deploys", threadId: null });
    test.flush();
    expect(shown.map(({ notice }) => [notice.title, notice.threadId, notice.url])).toEqual([
      ["Deploy", undefined, "/app/Ops/deploys"],
    ]);
    act(() => shown[0]?.click());
    expect(navigated).toEqual(["/app/Home/messages", "/app/Ops/deploys"]);
  });

  // spec: UI-1020
  test("a press of a notification the window did not show, reported here by the worker, opens its thread or url", () => {
    const listeners: Array<(target: { threadId?: string; url?: string }) => void> = [];
    const navigated: string[] = [];
    let focusedWindow = 0;
    const port: NotificationPort = {
      ...grantedPort([]),
      onWorkerClick: (listener) => {
        listeners.push(listener);
        return () => listeners.splice(listeners.indexOf(listener), 1);
      },
    };
    const test = setup(
      {
        notifications: port,
        hasFocus: () => false,
        focusWindow: () => {
          focusedWindow += 1;
        },
      },
      navigated,
    );
    act(() => listeners.at(-1)?.({ threadId: "t2", url: "/#thread=t2" }));
    expect(test.host.window.get(SELECTED_THREAD)).toBe("t2");
    act(() => listeners.at(-1)?.({ url: "/app/Home/messages" }));
    expect(navigated).toEqual(["/app/Home/messages"]);
    expect(focusedWindow).toBe(2);
  });

  // spec: UI-1705
  test.each(["command", "system", "push"] as const)(
    "only opening a %s thread notice leaves a standalone app for the normal app",
    (kind) => {
      const navigated: string[] = [];
      const shown: Array<{ notice: Notice; click: () => void }> = [];
      const workerClicks = new Set<(target: { threadId?: string; url?: string }) => void>();
      const port: NotificationPort = {
        ...grantedPort(shown),
        onWorkerClick: (click) => {
          workerClicks.add(click);
          return () => workerClicks.delete(click);
        },
      };
      let focusedWindow = 0;
      const test = testHost(undefined, { navigate: (url) => navigated.push(url), noticeTimers: new ManualTimers() });
      const app = { viewId: "dashboard", workspaceId: "w1" };
      test.host.window.set(WORKSPACE_APP, app);
      test.client.connected();
      test.client.index({
        workspaces: [workspace("w1"), workspace("w2")],
        threads: [thread("t2", "Tests", "w2")],
      });
      renderWithHost(
        <>
          <Notifier
            port={port}
            hasFocus={() => kind === "command"}
            focusWindow={() => {
              focusedWindow += 1;
            }}
          />
          <StandaloneCommandLine />
        </>,
        test,
      );
      test.flush();

      const target = { threadId: "t2", url: "/app/w2/tests" };
      if (kind !== "push") {
        act(() => test.host.notices.notify({ title: "Tests", body: "All green", ...target }));
      }
      expect(navigated).toEqual([]);
      expect(test.host.window.get(SELECTED_THREAD)).toBeUndefined();
      expect(test.host.window.get(WORKSPACE_APP)).toEqual(app);

      act(() => {
        if (kind === "command") {
          expect(screen.queryAllByTestId("mode-notice")).toHaveLength(0);
          test.host.commands.run("notice.open");
        } else if (kind === "system") {
          shown[0]?.click();
        } else {
          for (const click of workerClicks) click(target);
        }
      });
      expect(navigated).toEqual(["/#thread=t2"]);
      expect(test.host.window.get(SELECTED_THREAD)).toBeUndefined();
      expect(test.host.window.get(WORKSPACE_APP)).toEqual(app);
      expect(test.host.window.get(FOCUS_COMPOSER)).toBeUndefined();
      expect(focusedWindow).toBe(kind === "command" ? 0 : 1);
    },
  );

  // spec: UI-1019, UI-1707
  test("a notice's url loads in the window only when it is another page", () => {
    const here = "https://omfp.example/app/Home/messages/?name=Chat#x";
    expect(leadsElsewhere("/app/Home/messages", here)).toBe(false);
    expect(leadsElsewhere("/app/Home/messages?name=Other", here)).toBe(false);
    expect(leadsElsewhere("/app/Home/messages?standalone=1", here)).toBe(true);
    const standalone = "https://omfp.example/app/Home/messages?standalone=1";
    expect(leadsElsewhere("/app/Home/messages?full=1", standalone)).toBe(true);
    expect(leadsElsewhere("/app/Home/messages?standalone=1&name=Other", standalone)).toBe(false);
    expect(leadsElsewhere("/#thread=t1", "https://omfp.example/")).toBe(false);
    expect(leadsElsewhere("/#thread=t1", "https://omfp.example/?standalone=1")).toBe(true);
    expect(leadsElsewhere("/app/Home/other", here)).toBe(true);
    expect(leadsElsewhere("/", here)).toBe(true);
    expect(leadsElsewhere("/#thread=t1", "https://omfp.example/app/Home/messages?standalone=1")).toBe(true);
  });
});
