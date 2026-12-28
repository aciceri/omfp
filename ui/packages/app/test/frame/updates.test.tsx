/** L1 and L4 tests of a window moving to the page the daemon serves now. */

import { afterEach, describe, expect, test } from "bun:test";
import type { ReleaseStatus } from "@omfp/protocol";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { indexHtml, pageMark, releaseMark } from "../../index-html.ts";
import { readSnapshot, snapshot } from "../../src/frame/draft-snapshot.ts";
import type { DraftDevice, DraftStorage } from "../../src/frame/draft-storage.ts";
import { UpdateNotice } from "../../src/frame/update-notice.tsx";
import { browserUpdates, hasDrafts, restoreDrafts, type Updates } from "../../src/frame/updates.ts";
import {
  DRAFT_CREATING,
  DRAFT_MESSAGE,
  DRAFT_READS,
  DRAFT_THREAD,
  draftKey,
  draftPin,
  ERRORS,
  NO_DEFAULT_ACCOUNT,
  SUCCESSES,
  threadReadsKey,
} from "../../src/sdk/keys.ts";
import { renderWithHost, testHost } from "../support/host.tsx";

afterEach(cleanup);

const DRAFT = { text: "half a thought", images: [], pastes: [] };

// spec: UI-2140, UI-2141, UI-2123
test("a saved default is not an unsent message, and restoring a real draft keeps its confirmation check", () => {
  const { host } = testHost();
  const identity = {
    id: "Home",
    kind: "codex",
    node: "desk",
    account: "work",
    access: "full",
    tools: "omfp",
    checksLogin: false,
  } as const;
  const harness = { identity, offer: "a".repeat(64) };
  host.window.set(draftPin("w1"), { identity, model: "main" });
  expect(hasDrafts(host)).toBe(false);
  host.window.set(DRAFT_MESSAGE, DRAFT);
  for (const selection of ["auto", "pinned"] as const) {
    const thread = { workspaceId: "w1", harness, model: "codex/main", selection };
    host.window.set(DRAFT_THREAD, thread);
    const original = snapshot(host.window);
    expect(readSnapshot(structuredClone(original))).toEqual(original);
    for (const invalid of [
      { model: "claude/main" },
      { model: undefined },
      { harness: undefined, pi: true },
      { selection: "fallback" },
    ]) {
      expect(() => readSnapshot({ ...original, thread: { ...thread, ...invalid } })).toThrow("invalid wire value");
    }
  }
});

function fakeUpdates(more: Partial<Updates> = {}) {
  let hidden = false;
  const listeners = new Set<() => void>();
  const page = { reloads: 0, fails: false };
  const updates: Updates = {
    mark: "aa",
    previous: false,
    arrived: true,
    hidden: () => hidden,
    onVisibility: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reload: async () => {
      if (page.fails) throw new Error("full");
      page.reloads += 1;
    },
    ...more,
  };
  const hide = () => {
    hidden = true;
    act(() => {
      for (const listener of listeners) listener();
    });
  };
  return { updates, page, hide };
}

/** The notice in a window whose daemon serves `release`; `says` sends another status. */
function open(updates: Updates, release: ReleaseStatus) {
  const test = testHost();
  const { host, client } = test;
  client.connected();
  client.index({ release });
  test.flush();
  const rendered = renderWithHost(<UpdateNotice updates={updates} />, test);
  const says = async (next: ReleaseStatus) => {
    act(() => {
      client.indexEvents({ kind: "release_changed", release: next });
    });
    rendered.flush();
    await act(async () => {});
  };
  return { host, client, says };
}

const served = (web: string, pending: ReleaseStatus["pending"] = null): ReleaseStatus => ({ web, pending });

describe("an outdated window", () => {
  // spec: UI-1870
  test("offers to reload while it is looked at, and does it by itself once hidden without a draft", async () => {
    const { updates, page, hide } = fakeUpdates();
    const { host, says } = open(updates, served("aa"));
    expect(screen.queryByTestId("update-notice")).toBeNull();
    await says(served("bb"));
    expect(screen.getByTestId("update-notice").textContent).toContain("omfp was updated.");
    expect(page.reloads).toBe(0);

    act(() => host.window.set(draftKey("t1"), DRAFT));
    hide();
    expect(page.reloads).toBe(0);
    act(() => host.window.reset(draftKey("t1")));
    hide();
    hide();
    expect(page.reloads).toBe(1);
  });

  // spec: UI-1870
  test("just opened, it reloads by itself, but not again right after a reload", () => {
    const fresh = fakeUpdates({ arrived: false });
    open(fresh.updates, served("bb"));
    expect(fresh.page.reloads).toBe(1);
    cleanup();
    const again = fakeUpdates();
    open(again.updates, served("bb"));
    expect(again.page.reloads).toBe(0);
    expect(screen.getByTestId("update-reload")).toBeDefined();
  });

  // spec: UI-1870
  test("hidden, it does not reload again for a version its reload did not bring, but does for the next", async () => {
    const { updates, page, hide } = fakeUpdates();
    const { says } = open(updates, served("bb"));
    hide();
    expect(page.reloads).toBe(0);
    await says(served("cc"));
    expect(page.reloads).toBe(1);
  });

  // spec: UI-1870, UI-2122
  test("one reload stays pending across more taps and visibility changes", async () => {
    const saving = Promise.withResolvers<void>();
    let attempts = 0;
    const { updates, hide } = fakeUpdates({
      reload: () => {
        attempts++;
        return saving.promise;
      },
    });
    const { says } = open(updates, served("aa"));
    await says(served("bb"));
    const user = userEvent.setup();
    const button = screen.getByTestId("update-reload");
    await user.click(button);
    expect(button.hasAttribute("data-pending")).toBe(true);
    await user.click(button);
    hide();
    expect(attempts).toBe(1);
    await act(async () => saving.reject(new Error("worker unavailable")));
    expect(button.hasAttribute("data-pending")).toBe(false);
  });

  // spec: UI-2122
  test("failed reloads share one retryable banner and never blame images for an unrelated error", async () => {
    const { updates, page } = fakeUpdates();
    page.fails = true;
    const { host } = open(updates, served("bb"));
    const user = userEvent.setup();
    for (let i = 0; i < 5; i++) {
      await user.click(screen.getByTestId("update-reload"));
      await waitFor(() => expect(screen.getByTestId("update-notice").textContent).toContain("Couldn’t reload"));
    }
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByTestId("update-notice").textContent).not.toContain("image");
    expect(host.window.get(ERRORS)).toHaveLength(0);
    expect(page.reloads).toBe(0);
    page.fails = false;
    await user.click(screen.getByTestId("update-reload"));
    expect(page.reloads).toBe(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // spec: UI-1874
  test("showing the version before on purpose, it offers the undo and never reloads by itself", async () => {
    const { updates, page, hide } = fakeUpdates({ previous: true, arrived: false });
    const { client } = open(updates, served("bb"));
    hide();
    expect(page.reloads).toBe(0);
    await userEvent.setup().click(screen.getByTestId("update-undo"));
    expect(client.calls.map(({ method }) => method)).toContain("releases.undo");
  });
});

describe("an update that waits", () => {
  // spec: UI-1873
  test("is named, restarts when asked, and this window then follows it without asking", async () => {
    const { updates, page } = fakeUpdates();
    const { client, says } = open(updates, served("aa", { title: "Faster search" }));
    expect(screen.getByTestId("update-waiting").textContent).toContain("Faster search");
    await userEvent.setup().click(screen.getByTestId("update-restart"));
    expect(client.calls.map(({ method }) => method)).toContain("releases.restart");
    await says(served("bb"));
    expect(page.reloads).toBe(1);
  });
});

// spec: UI-1871
test("after its reload the window says so, with an undo", async () => {
  const { updates } = fakeUpdates();
  const { host, client } = open(updates, served("aa"));
  await waitFor(() => expect(host.window.get(SUCCESSES)).toHaveLength(1));
  act(() => host.window.get(SUCCESSES)[0]?.undo?.());
  expect(client.calls.map(({ method }) => method)).toContain("releases.undo");
});

function tab(limit = Number.POSITIVE_INFINITY) {
  const kept = new Map<string, string>();
  return {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (value.length > limit) throw new DOMException("full", "QuotaExceededError");
      kept.set(key, value);
    },
    removeItem: (key: string) => void kept.delete(key),
  };
}

function memory() {
  const records = new Map<string, unknown>();
  let serial = 0;
  const device: DraftDevice = {
    async save(snapshot) {
      const id = `draft-${++serial}`;
      records.set(id, structuredClone(snapshot));
      return id;
    },
    async take(id) {
      const snapshot = records.get(id);
      records.delete(id);
      return snapshot;
    },
    async drop(id) {
      records.delete(id);
    },
  };
  return { device, records };
}

describe("the page's reload", () => {
  function browser(href: string, more: Partial<DraftStorage> = {}) {
    const storage: DraftStorage = { tab: tab(), device: memory().device, login: null, current: () => true, ...more };
    const steps: string[] = [];
    const shown: string[] = [];
    const page = document.implementation.createHTMLDocument();
    page.head.innerHTML = '<meta name="omfp-release" content="aa">';
    const updates = browserUpdates({
      document: page,
      location: { href, replace: (url) => void steps.push(String(url)) },
      history: { state: null, replaceState: (_state, _title, url) => void shown.push(String(url)) },
      storage,
      takeOver: async () => void steps.push("take over"),
    });
    return { updates, steps, shown, storage };
  }

  // spec: UI-1870, UI-1872
  test("visiting a new chat leaves bookkeeping, not a phantom image draft", async () => {
    const { updates, steps, storage } = browser("https://omfp.example/");
    const { host } = testHost();
    host.window.get(DRAFT_MESSAGE);
    host.window.get(DRAFT_READS);
    host.window.get(NO_DEFAULT_ACCOUNT);
    expect(hasDrafts(host)).toBe(false);
    host.window.set(NO_DEFAULT_ACCOUNT, "w1");
    expect(hasDrafts(host)).toBe(false);
    await updates.reload(host);
    expect(steps).toEqual(["take over", "https://omfp.example/?updated=1"]);
    expect(storage.tab.getItem("omfp.stash")).toBeNull();
  });

  // spec: UI-1871, UI-1872
  test("lets the new worker in, opens the same place past the cache, and brings the drafts along once", async () => {
    const { updates, steps, storage } = browser("https://omfp.example/app/w/v?full=1&previous=#thread=t1");
    expect(updates).toMatchObject({ mark: "aa", previous: true, arrived: false });
    const before = testHost().host;
    before.window.set(draftKey("t1"), DRAFT);
    before.window.set(draftKey("t2"), { text: "", images: [], pastes: [] });
    before.window.get(DRAFT_READS);
    before.window.set(NO_DEFAULT_ACCOUNT, "w1");
    before.window.set(DRAFT_THREAD, { workspaceId: "w1" });
    await updates.reload(before);
    expect(steps).toEqual(["take over", "https://omfp.example/app/w/v?full=1&updated=1#thread=t1"]);

    const after = testHost().host;
    await restoreDrafts(after, storage);
    expect(after.window.get(draftKey("t1"))).toEqual(DRAFT);
    expect(after.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1" });
    expect(after.window.get(NO_DEFAULT_ACCOUNT)).toBeUndefined();
    const later = testHost().host;
    await restoreDrafts(later, storage);
    expect(later.window.get(draftKey("t1")).text).toBe("");
  });

  // spec: UI-1872
  test("a background chat survives a second update before its composer opens", async () => {
    const { updates, storage } = browser("https://omfp.example/");
    const first = testHost().host;
    const saved = JSON.stringify({
      drafts: [
        ["draft/unopened", DRAFT],
        ["draft/imageReads", []],
        ["draft/noDefaultAccount", "w1"],
        ["selectedThread", "wrong"],
      ],
    });
    storage.tab.setItem("omfp.stash", saved);
    await restoreDrafts(first, storage);
    expect(first.window.get(NO_DEFAULT_ACCOUNT)).toBeUndefined();
    expect(first.window.entries("selectedThread")).toHaveLength(0);
    await updates.reload(first);
    const second = testHost().host;
    await restoreDrafts(second, storage);
    expect(second.window.get(draftKey("unopened"))).toEqual(DRAFT);
  });

  const image = Object.freeze({ type: "image" as const, data: btoa("image".repeat(128)), mimeType: "image/png" });
  const picture = Object.freeze({ ...DRAFT, images: Object.freeze([image]) });

  // spec: UI-1870, UI-1970, UI-2123
  test("reads in new and background chats prevent automatic reload and finish before a requested reload", async () => {
    const { updates, steps, storage } = browser("https://omfp.example/");
    const { host } = testHost();
    const selected = Promise.withResolvers<boolean>();
    const other = Promise.withResolvers<boolean>();
    const otherReads = threadReadsKey("elsewhere");
    host.window.set(DRAFT_THREAD, { workspaceId: "w1" });
    host.window.set(otherReads, [other.promise]);
    expect(hasDrafts(host)).toBe(true);
    host.window.set(DRAFT_READS, [selected.promise]);
    const reload = updates.reload(host);
    await Promise.resolve();
    expect(steps).toEqual(["take over"]);
    host.window.set(DRAFT_MESSAGE, picture);
    host.window.reset(DRAFT_READS);
    selected.resolve(true);
    await Promise.resolve();
    expect(steps).toEqual(["take over"]);
    host.window.set(draftKey("elsewhere"), picture);
    host.window.reset(otherReads);
    other.resolve(true);
    await reload;
    expect(steps).toHaveLength(2);
    const next = testHost().host;
    await restoreDrafts(next, storage);
    expect(next.window.get(DRAFT_MESSAGE)).toEqual(picture);
    expect(next.window.get(draftKey("elsewhere"))).toEqual(picture);
    expect(next.window.get(otherReads)).toHaveLength(0);
    expect(next.window.get(DRAFT_READS)).toHaveLength(0);
  });

  // spec: UI-1970, UI-2123
  test("a failed attachment during reload leaves the message open for review", async () => {
    const { updates, steps } = browser("https://omfp.example/");
    const { host } = testHost();
    host.window.set(DRAFT_THREAD, { workspaceId: "w1" });
    host.window.set(DRAFT_MESSAGE, DRAFT);
    host.window.set(DRAFT_READS, [Promise.resolve(false)]);
    await expect(updates.reload(host)).rejects.toThrow(/attachment/);
    expect(steps).toEqual(["take over"]);
    expect(host.window.get(DRAFT_MESSAGE)).toEqual(DRAFT);
  });

  // spec: UI-1872, UI-2123
  test("waits for the device commit and restores only this tab's drafts, attachments and account once", async () => {
    const { device, records } = memory();
    const started = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    const { updates, steps, storage } = browser("https://omfp.example/", {
      tab: tab(100),
      device: {
        ...device,
        save: async (drafts) => {
          started.resolve();
          await commit.promise;
          return device.save(drafts);
        },
      },
    });
    const first = testHost().host;
    const thread = { workspaceId: "w1", model: "provider/model", thinkingLevel: "high", pi: true } as const;
    const message = {
      ...picture,
      pastes: [{ id: 1, text: "notes" }],
      files: [{ name: "notes.txt", path: "/notes.txt", size: 5 }],
    };
    first.window.set(DRAFT_MESSAGE, message);
    first.window.set(DRAFT_THREAD, thread);
    first.window.set(draftKey("elsewhere"), { ...picture, text: "" });
    const reloading = updates.reload(first);
    await started.promise;
    expect(steps).toEqual(["take over"]);
    commit.resolve();
    await reloading;
    expect(steps).toEqual(["take over", "https://omfp.example/?updated=1"]);
    expect(records.size).toBe(1);
    const other = testHost().host;
    await restoreDrafts(other, { ...storage, tab: tab() });
    expect(hasDrafts(other)).toBe(false);
    expect(records.size).toBe(1);
    const second = testHost().host;
    await restoreDrafts(second, storage);
    expect(second.window.get(DRAFT_THREAD)).toEqual(thread);
    expect(second.window.get(DRAFT_MESSAGE)).toEqual(message);
    expect(Object.isFrozen(second.window.get(DRAFT_MESSAGE).images[0])).toBe(true);
    expect(second.window.get(draftKey("elsewhere"))).toEqual({ ...picture, text: "" });
    expect(records.size).toBe(0);
    const last = testHost().host;
    await restoreDrafts(last, storage);
    expect(hasDrafts(last)).toBe(false);
  });

  // spec: UI-1872, UI-2123
  test("a single-window phone can reopen during the update without its old tab", async () => {
    const phone = tab(100);
    const { updates, storage } = browser("https://omfp.example/", { phone });
    const first = testHost().host;
    first.window.set(draftKey("a"), picture);
    await updates.reload(first);
    const next = testHost().host;
    await restoreDrafts(next, { ...storage, tab: tab() });
    expect(next.window.get(draftKey("a"))).toEqual(picture);
    expect(hasDrafts(first)).toBe(true);
  });

  // spec: UI-1872, UI-2123
  test("a quota error on text uses device storage, and a small picture can use the tab without a database", async () => {
    const { device } = memory();
    const denied = async () => {
      throw new DOMException("private", "SecurityError");
    };
    for (const [draft, more] of [
      [DRAFT, { tab: tab(64) }],
      [picture, { device: { ...device, save: denied } }],
    ] as const) {
      const { storage, updates } = browser("https://omfp.example/", more);
      const host = testHost().host;
      host.window.set(draftKey("t1"), draft);
      await updates.reload(host);
      const after = testHost().host;
      await restoreDrafts(after, storage);
      expect(after.window.get(draftKey("t1"))).toEqual(draft);
    }
  });

  // spec: UI-1872, UI-2122, UI-2123
  test("a failed handoff keeps the draft here, cleans the device and explains it without exposing the draft", async () => {
    const { device, records } = memory();
    const { updates, steps } = browser("https://omfp.example/", { device, tab: tab(0) });
    const { host } = open({ ...updates, arrived: true }, served("bb"));
    host.window.set(draftKey("a"), picture);
    await userEvent.setup().click(screen.getByTestId("update-reload"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn’t save");
    expect(alert.textContent).not.toContain(picture.text);
    expect(host.window.get(draftKey("a"))).toEqual(picture);
    expect(records.size).toBe(0);
    expect(steps).toEqual(["take over"]);
  });

  // spec: UI-2123
  test("an edit while the device writes cannot be lost to a stale reload", async () => {
    const { device, records } = memory();
    const { host } = testHost();
    host.window.set(draftKey("a"), picture);
    const { updates, steps, storage } = browser("https://omfp.example/", {
      device: {
        ...device,
        save: (snapshot) => {
          host.window.set(draftKey("a"), DRAFT);
          return device.save(snapshot);
        },
      },
    });
    await updates.reload(host);
    expect(steps).toHaveLength(2);
    const next = testHost().host;
    await restoreDrafts(next, storage);
    expect(next.window.get(draftKey("a"))).toEqual(DRAFT);
    expect(records.size).toBe(0);
  });

  // spec: UI-2123
  test("a change of sign-in in another tab cannot bring a previous user's drafts into the new login", async () => {
    for (const draft of [DRAFT, picture]) {
      const { storage, updates } = browser("https://omfp.example/", { login: "old" });
      const host = testHost().host;
      host.window.set(draftKey("a"), draft);
      await updates.reload(host);
      const fresh = testHost().host;
      await restoreDrafts(fresh, { ...storage, login: "new" });
      expect(hasDrafts(fresh)).toBe(false);
    }
  });

  // spec: UI-2123
  test("a failed device read can be retried on reopening, even after the tab went away", async () => {
    const { device, records } = memory();
    const { storage, updates } = browser("https://omfp.example/", { phone: tab(), device });
    const host = testHost().host;
    host.window.set(draftKey("a"), picture);
    await updates.reload(host);
    const next = testHost().host;
    await restoreDrafts(next, {
      ...storage,
      tab: tab(),
      device: {
        ...device,
        take: async () => {
          throw new DOMException("busy", "AbortError");
        },
      },
    });
    expect(hasDrafts(next)).toBe(false);
    expect(next.window.get(ERRORS)).toHaveLength(1);
    expect(records.size).toBe(1);
    next.window.set(draftKey("a"), DRAFT);
    await expect(updates.reload(next)).rejects.toThrow(/earlier draft/i);
    expect(records.size).toBe(1);
    const reopened = testHost().host;
    await restoreDrafts(reopened, { ...storage, tab: tab() });
    expect(reopened.window.get(draftKey("a"))).toEqual(picture);
    expect(records.size).toBe(0);
  });

  // spec: UI-2123
  test("when publishing and cleaning up both fail, the save error still explains the retry", async () => {
    const { device } = memory();
    const cleanup = new DOMException("interrupted", "AbortError");
    const { updates, steps } = browser("https://omfp.example/", {
      tab: tab(0),
      device: {
        ...device,
        drop: async () => {
          throw cleanup;
        },
      },
    });
    const host = testHost().host;
    host.window.set(draftKey("a"), picture);
    const failure = await updates.reload(host).catch((error: unknown) => error);
    expect(failure).toMatchObject({ reason: "saveFailed" });
    if (!(failure instanceof Error && failure.cause instanceof AggregateError)) throw new Error("Missing both causes.");
    expect(failure.cause.errors[0]).toMatchObject({ name: "QuotaExceededError" });
    expect(failure.cause.errors[1]).toBe(cleanup);
    expect(steps).toEqual(["take over"]);
    expect(host.window.get(draftKey("a"))).toEqual(picture);
  });

  // spec: UI-2123
  test("continuous edits and a chat being created keep the window open without abandoned copies", async () => {
    const { device, records } = memory();
    const host = testHost().host;
    host.window.set(draftKey("a"), picture);
    let writes = 0;
    const { updates, steps } = browser("https://omfp.example/", {
      device: {
        ...device,
        save: (snapshot) => {
          host.window.set(draftKey("a"), { ...picture, text: String(++writes) });
          return device.save(snapshot);
        },
      },
    });
    await expect(updates.reload(host)).rejects.toThrow(/changed/);
    expect(writes).toBe(3);
    expect(host.window.get(draftKey("a")).text).toBe("3");
    host.window.set(DRAFT_CREATING, true);
    await expect(updates.reload(host)).rejects.toThrow(/starting/);
    expect(writes).toBe(3);
    expect(records.size).toBe(0);
    expect(steps).toEqual(["take over", "take over"]);
  });

  // spec: UI-2123
  test("a change of login while saving cancels the reload and leaves no ticket", async () => {
    let current = true;
    const { device, records } = memory();
    const { updates, steps, storage } = browser("https://omfp.example/", {
      current: () => current,
      device: {
        ...device,
        save: (snapshot) => {
          current = false;
          return device.save(snapshot);
        },
      },
    });
    const { host } = testHost();
    host.window.set(draftKey("a"), picture);
    await expect(updates.reload(host)).rejects.toThrow(/sign-in/);
    expect(steps).toEqual(["take over"]);
    expect(records.size).toBe(0);
    current = true;
    const next = testHost().host;
    await restoreDrafts(next, storage);
    expect(hasDrafts(next)).toBe(false);
  });

  // spec: UI-1872, UI-2123
  test("malformed storage cannot break startup or put an incomplete draft in a composer", async () => {
    for (const bad of [
      "{",
      '{"drafts":[null]}',
      '{"drafts":[["draft/a",{"text":"partial"}]]}',
      '{"drafts":[],"thread":{"workspaceId":3}}',
    ]) {
      const { host } = testHost();
      const { storage } = browser("https://omfp.example/");
      storage.tab.setItem("omfp.stash", bad);
      await restoreDrafts(host, storage);
      expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
      expect(hasDrafts(host)).toBe(false);
      expect(host.window.get(ERRORS)).toHaveLength(1);
    }
  });

  // spec: UI-1871
  test("knows where it came from and takes the parameter out of the address", () => {
    const { updates, shown } = browser("https://omfp.example/?updated=1#thread=t1");
    expect(updates.arrived).toBe(true);
    expect(shown).toEqual(["https://omfp.example/#thread=t1"]);
  });
});

describe("the page", () => {
  const html = (main: string) => indexHtml({ importMap: { imports: {} }, styles: ["/main-1.css"], main });

  // spec: UI-1870
  test("carries a mark of what it loads, the same for the daemon and the window", () => {
    const page = document.implementation.createHTMLDocument();
    page.head.innerHTML = /<meta name="omfp-release"[^>]*>/.exec(html("/main-1.js"))?.[0] ?? "";
    expect(pageMark(page)).toBe(releaseMark(html("/main-1.js")));
    expect(releaseMark(html("/main-2.js"))).not.toBe(releaseMark(html("/main-1.js")));
    expect(releaseMark("<title>omfp</title>")).toBeNull();
  });

  // spec: UI-1874
  test("offers the version before when nothing drew in time, without the bundle", () => {
    const script = /<script>(setTimeout[\s\S]*?)<\/script>/.exec(html("/main-1.js"))?.[1] ?? "";
    const root = document.createElement("div");
    let late: (() => void) | undefined;
    const run = new Function("setTimeout", "document", script);
    const page = {
      getElementById: () => root,
      createElement: (name: string) => document.createElement(name),
    };
    run((fire: () => void, ms: number) => {
      expect(ms).toBe(20_000);
      late = fire;
    }, page);
    root.append(document.createElement("main"));
    late?.();
    expect(root.querySelector("a")).toBeNull();
    root.replaceChildren();
    late?.();
    expect(root.querySelector("a")?.getAttribute("href")).toBe("/?previous");
  });
});
