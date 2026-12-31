/** L4: local actions and notices while a peer draft owns the main panel (UI-1727). */

import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DRAFT_THREAD, NOTICES, SELECTED_THREAD } from "../../src/sdk/index.ts";
import { FLAVOR_SETTINGS, thread, workspace } from "../support/fixtures.ts";
import { Frame } from "../support/flavor-frame.tsx";
import { ManualTimers, renderWithHost, testHost } from "../support/host.tsx";
import { installResizeObserver, resize } from "../support/resize.ts";

afterEach(() => {
  cleanup();
  document.head.innerHTML = "";
});

async function openPeerDraft(waiting = false) {
  const base = testHost(undefined, { noticeTimers: new ManualTimers(), reportTimers: new ManualTimers() });
  base.client.answers.set("widgets.report", () => ({}));
  base.client.answers.set("threads.archive", () => ({}));
  base.client.answers.set("user.call", () => ({
    machine: "build",
    origin: "https://build.test",
    name: "docs",
    workspaceId: "w1",
    online: true,
    threads: [],
  }));
  const view = renderWithHost(<Frame registry={new Map()} hasFocus={() => true} />, base);
  view.client.connected();
  view.client.index({
    workspaces: [workspace("w1")],
    threads: [thread("t1", "checkout", "w1", { needsAttention: waiting, updatedAt: 5 })],
    settings: { ...FLAVOR_SETTINGS, remoteIndexes: ["remote.index.example"] },
  });
  act(() => view.host.window.set(SELECTED_THREAD, "t1"));
  view.flush();
  const section = (await screen.findByText("↗ build")).closest<HTMLElement>(".omfp-wsection");
  if (!section) throw new Error("Missing import");
  const user = userEvent.setup();
  await user.click(within(section).getByText("+ thread"));
  return { ...view, user, panel: screen.getByTestId("remote-workspace") };
}

// spec: UI-1727, UI-1023
test("archiving the last local thread leaves the peer draft mounted", async () => {
  const { host, user, panel } = await openPeerDraft();
  await user.click(screen.getByTestId("row-archive-thread"));
  expect(host.window.get(SELECTED_THREAD)).toBeUndefined();
  expect(screen.queryByTestId("remote-workspace") === panel).toBe(true);
  expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
});

// spec: UI-1727, UI-201
test("the narrow strip can reselect the hidden local thread", async () => {
  const restore = installResizeObserver();
  try {
    const { user } = await openPeerDraft(true);
    resize(screen.getByTestId("app"), 900);
    const local = screen.getByTestId("strip-thread");
    expect(local.dataset.selected).toBeUndefined();
    await user.click(local);
    expect(screen.queryAllByTestId("remote-workspace")).toHaveLength(0);
    expect(local.dataset.selected).toBe("true");
  } finally {
    restore();
  }
});

// spec: UI-1727, UI-937, UI-192
test("an agent notice names its hidden local thread until Back visits it", async () => {
  const { client, flush, host, user } = await openPeerDraft();
  client.thread("t1", []);
  flush();
  client.threadEvents("t1", { kind: "notify", id: "n1", connection: 1, title: "Build", body: "Ready" });
  flush();
  expect(host.window.get(NOTICES).at(-1)?.title).toBe("checkout: Build");
  await user.click(screen.getByText("Back to local"));
  expect(host.window.get(NOTICES)).toHaveLength(0);
});

// spec: UI-1727, UI-020, UI-192
test("a hidden local thread goes unread and its notice opens it from the peer panel", async () => {
  const { client, flush, host, panel } = await openPeerDraft();
  client.indexEvents({
    kind: "thread_upserted",
    thread: thread("t1", "checkout", "w1", { updatedAt: 9, needsAttention: true }),
  });
  flush();
  expect(screen.queryAllByTestId("unread")).toHaveLength(1);
  const notice = within(panel.parentElement ?? document.body).getByTestId("mode-notice");
  expect(notice.dataset.thread).toBe("t1");
  fireEvent.click(notice);
  expect(screen.queryAllByTestId("remote-workspace")).toHaveLength(0);
  expect(host.window.get(NOTICES)).toHaveLength(0);
  expect(screen.queryAllByTestId("unread")).toHaveLength(0);
});
