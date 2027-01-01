/** L4: local actions and notices while a peer draft owns the main panel (UI-1727). */

import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DRAFT_MESSAGE, DRAFT_THREAD, NOTICES, SELECTED_THREAD, useHost, usePhoneAreas } from "../../src/sdk/index.ts";
import { REMOTE_TARGET } from "../../src/sdk/keys.ts";
import { FLAVOR_SETTINGS, thread, workspace } from "../support/fixtures.ts";
import { Frame } from "../support/flavor-frame.tsx";
import { ManualTimers, renderWithHost, testHost } from "../support/host.tsx";
import { installResizeObserver, resize } from "../support/resize.ts";

afterEach(() => {
  cleanup();
  document.head.innerHTML = "";
});

async function openPeerDraft(waiting = false, threads: object[] = []) {
  const base = testHost(undefined, { noticeTimers: new ManualTimers(), reportTimers: new ManualTimers() });
  base.client.answers.set("widgets.report", () => ({}));
  base.client.answers.set("threads.archive", () => ({}));
  base.client.answers.set("user.call", () => ({
    machine: "build",
    origin: "https://build.test",
    name: "docs",
    workspaceId: "w1",
    online: true,
    threads,
  }));
  const peer = testHost();
  peer.client.connected();
  peer.client.index({ workspaces: [workspace("w1")], threads: [], settings: FLAVOR_SETTINGS });
  peer.client.views("w1", {});
  peer.flush();
  const view = renderWithHost(
    <Frame registry={new Map()} hasFocus={() => true} openPeer={() => ({ host: peer.host, close: () => {} })} />,
    base,
  );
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
  return { ...view, user, peer, panel: screen.getByTestId("remote-workspace") };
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
test("an agent notice names its hidden local thread until the sidebar visits it", async () => {
  const { client, flush, host, user } = await openPeerDraft();
  client.thread("t1", []);
  flush();
  client.threadEvents("t1", { kind: "notify", id: "n1", connection: 1, title: "Build", body: "Ready" });
  flush();
  expect(host.window.get(NOTICES).at(-1)?.title).toBe("checkout: Build");
  await user.click(screen.getByTestId("thread-row"));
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

// spec: UI-1735
test("a phone reaches the shared sidebar from a peer, online and offline", async () => {
  const restore = installResizeObserver();
  try {
    const { user, peer } = await openPeerDraft();
    resize(screen.getByTestId("app"), 390);
    resize(screen.getByTestId("peer-view"), 390);
    const threadsButton = () => {
      const bars = screen.getAllByTestId("area-bar").filter((bar) => bar.closest("[inert]") === null);
      expect(bars).toHaveLength(1);
      return within(bars[0] as HTMLElement).getByText("Threads");
    };
    const column = screen.getByTestId("left-column");
    await user.click(threadsButton());
    expect(column.dataset.open).toBe("true");
    const shell = screen.getAllByTestId("shell")[0] as HTMLElement;
    const bar = screen.getByTestId("area-bar");
    expect(shell.contains(bar)).toBe(false);
    await user.click(within(bar).getByText("Chat"));
    expect(column.dataset.open).toBeUndefined();
    act(() => peer.client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 1000, error: "lost" }));
    peer.flush();
    expect(screen.getByTestId("remote-workspace").hasAttribute("inert")).toBe(true);
    expect(within(screen.getByTestId("remote-workspace")).getByTestId("connection-banner")).toBeDefined();
    expect(screen.queryByTestId("area-bar")).toBeNull();
    expect(shell.contains(screen.getByTestId("phone-threads"))).toBe(false);
    await user.click(screen.getByTestId("phone-threads"));
    expect(column.dataset.open).toBe("true");
    await user.click(screen.getByTestId("phone-threads"));
    expect(column.dataset.open).toBeUndefined();
    await user.click(screen.getByTestId("phone-threads"));
    expect(column.dataset.open).toBe("true");
    await user.click(screen.getByTestId("thread-row"));
    expect(screen.queryByTestId("remote-workspace")).toBeNull();
    expect(column.dataset.open).toBeUndefined();
  } finally {
    restore();
  }
});

// spec: UI-1735
test("keys on Show threads act on the shared sidebar from an online peer", async () => {
  const { user, host } = await openPeerDraft();
  const main = screen.getByTestId("remote-workspace").parentElement as HTMLElement;
  await user.click(screen.getByTestId("left-collapse"));
  const show = within(main).getByTestId("left-expand");
  show.focus();
  fireEvent.keyDown(show, { key: "j", code: "KeyJ" });
  expect(screen.queryByTestId("remote-workspace")).toBeNull();
  expect(host.window.get(SELECTED_THREAD)).toBe("t1");
});

// spec: UI-1735
test("a collapsed sidebar can be shown from a peer, online and offline", async () => {
  const { user, peer } = await openPeerDraft();
  const main = screen.getByTestId("remote-workspace").parentElement as HTMLElement;
  for (const offline of [false, true]) {
    if (offline) {
      act(() => peer.client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 1000, error: "lost" }));
      peer.flush();
    }
    await user.click(screen.getByTestId("left-collapse"));
    expect(screen.getByTestId("left-column").hidden).toBe(true);
    const show = within(main).getByTestId("left-expand");
    expect(show.closest("[inert]")).toBeNull();
    await user.click(show);
    expect(screen.getByTestId("left-column").hidden).toBe(false);
    if (offline) {
      await user.click(screen.getByTestId("left-collapse"));
      const button = within(main).getByTestId("left-expand");
      button.focus();
      fireEvent.keyDown(button, { key: "j", code: "KeyJ" });
      expect(screen.queryByTestId("remote-workspace")).toBeNull();
    }
  }
});

const barHosts: unknown[] = [];

function LocalBar() {
  barHosts.push(useHost());
  const controls = usePhoneAreas();
  return (
    <button type="button" data-testid="local-bar" onClick={() => controls?.select("threads")}>
      {controls?.areas.join(" ")}
    </button>
  );
}

// spec: UI-1735
test("a peer's broken phone bar gives way to the local one, on the local host's widgets and the peer's areas", async () => {
  const restore = installResizeObserver();
  try {
    const peer = testHost();
    peer.client.connected();
    peer.client.index({
      workspaces: [workspace("w1")],
      threads: [],
      settings: { ...FLAVOR_SETTINGS, shell: { phoneBar: "omfp:gone" } },
    });
    peer.client.views("w1", { manifest: null });
    peer.flush();
    barHosts.length = 0;
    const base = testHost();
    base.client.answers.set("user.call", () => ({
      machine: "build",
      origin: "https://build.test",
      name: "docs",
      workspaceId: "w1",
      online: true,
      threads: [],
    }));
    const { client, flush, host } = renderWithHost(
      <Frame
        registry={new Map([["omfp:local-bar", LocalBar]])}
        openPeer={() => ({ host: peer.host, close: () => {} })}
      />,
      base,
    );
    client.connected();
    client.index({
      workspaces: [workspace("w1")],
      threads: [],
      settings: {
        ...FLAVOR_SETTINGS,
        shell: { ...FLAVOR_SETTINGS.shell, phoneBar: "omfp:local-bar" },
        remoteIndexes: ["remote.index.example"],
      },
    });
    flush();
    const section = (await screen.findByText("↗ build")).closest<HTMLElement>(".omfp-wsection");
    if (!section) throw new Error("Missing import");
    const user = userEvent.setup();
    await user.click(within(section).getByText("+ thread"));
    resize(screen.getByTestId("app"), 390);
    barHosts.length = 0;
    resize(screen.getByTestId("peer-view"), 390);
    const bar = screen.getByTestId("local-bar");
    expect(barHosts.length).toBeGreaterThan(0);
    expect(barHosts.every((used) => used === host)).toBe(true);
    expect(bar.textContent).toContain("threads chat");
    await user.click(bar);
    expect(screen.getByTestId("left-column").dataset.open).toBe("true");
  } finally {
    restore();
  }
});

// spec: UI-1735
test("a narrow peer panel in a wide window offers no drawer", async () => {
  const restore = installResizeObserver();
  try {
    await openPeerDraft();
    resize(screen.getByTestId("app"), 1200);
    resize(screen.getByTestId("peer-view"), 600);
    const bar = within(screen.getByTestId("peer-view")).getByTestId("area-bar");
    expect(within(bar).queryByText("Threads")).toBeNull();
  } finally {
    restore();
  }
});

// spec: UI-1735
test("keys on the offline phone button act on the shared sidebar", async () => {
  const restore = installResizeObserver();
  try {
    const { peer, host } = await openPeerDraft();
    resize(screen.getByTestId("app"), 390);
    act(() => peer.client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 1000, error: "lost" }));
    peer.flush();
    const button = screen.getByTestId("phone-threads");
    button.focus();
    fireEvent.keyDown(button, { key: "j", code: "KeyJ" });
    expect(screen.queryByTestId("remote-workspace")).toBeNull();
    expect(host.window.get(SELECTED_THREAD)).toBe("t1");
  } finally {
    restore();
  }
});

// spec: UI-1735
test("Show threads keeps the focus when the peer is lost", async () => {
  const { user, peer, host } = await openPeerDraft();
  const main = screen.getByTestId("remote-workspace").parentElement as HTMLElement;
  await user.click(screen.getByTestId("left-collapse"));
  within(main).getByTestId("left-expand").focus();
  act(() => peer.client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 1000, error: "lost" }));
  peer.flush();
  const show = within(main).getByTestId("left-expand");
  expect(show.closest("[inert]")).toBeNull();
  expect(document.activeElement === show).toBe(true);
  fireEvent.keyDown(show, { key: "j", code: "KeyJ" });
  expect(host.window.get(SELECTED_THREAD)).toBe("t1");
  expect(screen.queryByTestId("remote-workspace")).toBeNull();
});

// spec: UI-1735, UI-987
test("the new workspace key opens the shared sidebar's field from a peer", async () => {
  const { user } = await openPeerDraft();
  await user.click(screen.getByTestId("left-collapse"));
  (document.activeElement as HTMLElement | null)?.blur();
  const view = screen.getByTestId("peer-view");
  await act(async () => {
    fireEvent.keyDown(view, { key: " ", code: "Space" });
    fireEvent.keyDown(view, { key: "w", code: "KeyW" });
  });
  expect(screen.getByTestId("left-column").hidden).toBe(false);
  expect(screen.getByTestId("new-workspace-input")).toBeDefined();
});

// spec: UI-1735
test("an unsent local draft stays listed behind a peer and reopens, an empty one is not", async () => {
  const { user, host } = await openPeerDraft();
  act(() => {
    host.window.set(DRAFT_THREAD, { workspaceId: "w1" });
    host.window.set(SELECTED_THREAD, undefined);
  });
  expect(screen.queryByTestId("draft-thread")).toBeNull();
  act(() => {
    host.window.set(DRAFT_MESSAGE, { ...host.window.get(DRAFT_MESSAGE), text: "unsent" });
  });
  const draft = screen.getByTestId("draft-thread");
  expect(draft.getAttribute("aria-current")).not.toBe("true");
  await user.click(draft);
  expect(screen.queryByTestId("remote-workspace")).toBeNull();
  expect(host.window.get(DRAFT_MESSAGE).text).toBe("unsent");
});

// spec: UI-1735, UI-201
test("opening the drawer focuses the selected imported thread", async () => {
  const restore = installResizeObserver();
  try {
    const { user } = await openPeerDraft(false, [
      { id: "r1", title: "Publish", updatedAt: 1, needsAttention: false, settled: true },
    ]);
    await user.click(screen.getByText("Publish"));
    resize(screen.getByTestId("app"), 900);
    await user.click(screen.getByTestId("left-toggle"));
    expect(document.activeElement?.getAttribute("data-remote-thread")).toBe("r1");
  } finally {
    restore();
  }
});

// spec: UI-1735, UI-987
test("the new workspace key opens the drawer of a narrow or phone frame from a peer", async () => {
  const restore = installResizeObserver();
  try {
    await openPeerDraft();
    const view = screen.getByTestId("peer-view");
    for (const width of [900, 390]) {
      resize(screen.getByTestId("app"), width);
      (document.activeElement as HTMLElement | null)?.blur();
      await act(async () => {
        fireEvent.keyDown(view, { key: " ", code: "Space" });
        fireEvent.keyDown(view, { key: "w", code: "KeyW" });
      });
      expect(screen.getByTestId("left-column").dataset.open).toBe("true");
      expect(document.activeElement?.closest('[data-testid="left-column"]')).not.toBeNull();
      expect(document.activeElement?.tagName).toBe("INPUT");
    }
  } finally {
    restore();
  }
});

// spec: UI-1735
test("a phone-sized peer in a narrow window keeps its bar outside the open drawer", async () => {
  const restore = installResizeObserver();
  try {
    const { user } = await openPeerDraft();
    resize(screen.getByTestId("app"), 720);
    resize(screen.getByTestId("peer-view"), 670);
    const bar = screen.getByTestId("area-bar");
    expect(screen.getAllByTestId("shell")[0]?.contains(bar)).toBe(false);
    await user.click(within(bar).getByText("Threads"));
    expect(screen.getByTestId("left-column").dataset.open).toBe("true");
    await user.click(within(bar).getByText("Chat"));
    expect(screen.getByTestId("left-column").dataset.open).toBeUndefined();
  } finally {
    restore();
  }
});

// spec: UI-1735
test("the peer's commands include the shared sidebar's", async () => {
  const { peer } = await openPeerDraft();
  act(() => void peer.host.commands.run("threads.collapse"));
  expect(screen.getByTestId("left-column").hidden).toBe(true);
  act(() => void peer.host.commands.run("threads.toggle"));
  expect(screen.getByTestId("left-column").hidden).toBe(false);
  await act(async () => void peer.host.commands.run("workspace.new"));
  expect(screen.getByTestId("new-workspace-input")).toBeDefined();
});

// spec: UI-1735, UI-987
test("the peer offers collapsing the sidebar only where the sidebar does", async () => {
  const restore = installResizeObserver();
  try {
    const { peer } = await openPeerDraft();
    for (const [width, offered] of [
      [1200, true],
      [900, false],
      [390, false],
    ] as const) {
      resize(screen.getByTestId("app"), width);
      expect(peer.host.commands.resolve("threads.collapse") !== undefined).toBe(offered);
    }
  } finally {
    restore();
  }
});

// spec: UI-1735
test("the next thread key steps through the shared sidebar from a peer", async () => {
  const { host } = await openPeerDraft();
  await act(async () => {
    fireEvent.keyDown(screen.getByTestId("peer-view"), { key: "j", code: "KeyJ", altKey: true });
  });
  expect(screen.queryByTestId("remote-workspace")).toBeNull();
  expect(host.window.get(SELECTED_THREAD)).toBe("t1");
});

// spec: UI-1735
test("New workspace from a peer's commands sheet returns to the field already open", async () => {
  const restore = installResizeObserver();
  try {
    const { user, peer } = await openPeerDraft();
    resize(screen.getByTestId("app"), 390);
    resize(screen.getByTestId("peer-view"), 390);
    await act(async () => void peer.host.commands.run("workspace.new"));
    await user.type(screen.getByTestId("new-workspace-input"), "draft");
    await user.click(within(screen.getByTestId("area-bar")).getByText("Chat"));
    expect(screen.getByTestId("left-column").dataset.open).toBeUndefined();
    await user.click(within(screen.getByTestId("area-bar")).getByText("Commands"));
    await user.click(within(screen.getByTestId("commands-sheet")).getByText("New workspace"));
    expect(screen.getByTestId("left-column").dataset.open).toBe("true");
    const input = screen.getByTestId("new-workspace-input") as HTMLInputElement;
    expect(document.activeElement === input).toBe(true);
    expect(input.value).toBe("draft");
  } finally {
    restore();
  }
});

// spec: UI-1735, UI-989, UI-991
test("thread steps walk local and imported threads in the order shown, whatever their ids", async () => {
  const imported = (id: string, title: string) => ({
    id,
    title,
    updatedAt: 1,
    needsAttention: false,
    settled: true,
  });
  const { user, host, client, flush, peer } = await openPeerDraft(false, [
    imported("t1", "Publish"),
    imported("r2", "Review"),
  ]);
  for (const id of ["t1", "r2"]) {
    peer.client.indexEvents({ kind: "thread_upserted", thread: thread(id, id, "w1") });
  }
  client.indexEvents({ kind: "thread_upserted", thread: thread("t9", "last", "w1", { position: 9 }) });
  flush();
  const shown = () => {
    const target = host.window.get(REMOTE_TARGET);
    return target === undefined ? `local ${host.window.get(SELECTED_THREAD)}` : `peer ${target.threadId}`;
  };
  const press = async (key: string) => {
    const from = screen.queryByTestId("peer-view") ?? screen.getByTestId("app");
    await act(async () => {
      fireEvent.keyDown(from, { key, code: `Key${key.toUpperCase()}`, altKey: true });
    });
    return shown();
  };
  await user.click(screen.getByText("Publish"));
  expect(shown()).toBe("peer t1");
  const walked = [await press("j"), await press("j"), await press("j"), await press("j")];
  expect(walked[0]).toBe("peer r2");
  expect(new Set(walked)).toEqual(new Set(["peer r2", "local t1", "local t9", "peer t1"]));
  expect(walked[3]).toBe("peer t1");
  expect(await press("k")).toBe(walked[2] as string);
  act(() => void host.commands.run("thread.first"));
  const first = shown();
  act(() => void host.commands.run("thread.last"));
  expect([first, shown()]).toEqual(["local t1", "peer r2"]);
});

// spec: UI-1735, UI-092
test("losing the peer is announced outside its inert view", async () => {
  const { peer } = await openPeerDraft();
  act(() => peer.client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 1000, error: "lost" }));
  peer.flush();
  const region = screen.getAllByTestId("live-region").find((element) => element.closest("[inert]") === null);
  expect(region?.textContent).toBe("docs on build is offline");
});

// spec: UI-1735, UI-095
test("the command line opens on the peer from its sidebar row, and no key moves the hidden local thread", async () => {
  const { user, client, flush } = await openPeerDraft(false, [
    { id: "r1", title: "Publish", updatedAt: 1, needsAttention: false, settled: true },
  ]);
  client.indexEvents({ kind: "thread_upserted", thread: thread("t2", "last", "w1", { position: 9 }) });
  flush();
  await user.click(screen.getByText("Publish"));
  const row = document.querySelector<HTMLElement>("[data-remote-thread=r1]");
  if (!row) throw new Error("Missing imported row");
  row.focus();
  await act(async () => {
    fireEvent.keyDown(row, { key: ":", code: "Semicolon", shiftKey: true });
  });
  expect(screen.getByTestId("peer-view").querySelector("[data-omfp-cmdline]")).not.toBeNull();
  fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
  await user.click(screen.getByTestId("left-collapse"));
  const show = within(screen.getByTestId("peer-view")).getByTestId("left-expand");
  show.focus();
  fireEvent.keyDown(show, { key: "ArrowDown", code: "ArrowDown", altKey: true });
  fireEvent.keyDown(show, { key: "ArrowUp", code: "ArrowUp", altKey: true });
  expect(client.callsTo("threads.reorder")).toHaveLength(0);
});

// spec: UI-1735, UI-991
test("stepping from a sidebar row moves the focus between local and imported rows", async () => {
  const { user } = await openPeerDraft(false, [
    { id: "r1", title: "Publish", updatedAt: 1, needsAttention: false, settled: true },
  ]);
  await user.click(screen.getByText("Publish"));
  const imported = document.querySelector<HTMLElement>("[data-remote-thread=r1]");
  imported?.focus();
  await act(async () => void fireEvent.keyDown(imported as Element, { key: "j", code: "KeyJ" }));
  expect(document.activeElement?.getAttribute("data-thread-id")).toBe("t1");
  await act(async () => void fireEvent.keyDown(document.activeElement as Element, { key: "j", code: "KeyJ" }));
  expect(document.activeElement?.getAttribute("data-remote-thread")).toBe("r1");
});

// spec: UI-1735
test("only the shown import's section passes keys on, and only to a live peer", async () => {
  const { user, peer, client } = await openPeerDraft(false, [
    { id: "r1", title: "Publish", updatedAt: 1, needsAttention: false, settled: true },
  ]);
  await user.click(screen.getByText("Publish"));
  const ran: string[] = [];
  const removals = ["cmdline.open", "thread.new", "test.destroy"].map((id) =>
    peer.host.commands.register({ id, title: id, run: () => void ran.push(id) }),
  );
  const colon = (element: Element | null) => {
    (element as HTMLElement).focus();
    fireEvent.keyDown(element as Element, { key: ":", code: "Semicolon", shiftKey: true });
  };
  const imported = document.querySelector("[data-remote-thread=r1]");
  const create = () => fireEvent.keyDown(imported as Element, { key: "n", code: "KeyN", altKey: true });
  colon(imported);
  create();
  expect(ran).toEqual(["cmdline.open", "thread.new"]);
  colon(screen.getByTestId("thread-row"));
  expect(ran).toHaveLength(2);
  act(() => client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 1000, error: "lost" }));
  colon(imported);
  create();
  expect(ran).toHaveLength(2);
  for (const remove of removals) remove();
});
