/** L1 and L4 tests of a window moving to the page the daemon serves now. */

import { afterEach, describe, expect, test } from "bun:test";
import type { ReleaseStatus } from "@omfp/protocol";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { indexHtml, pageMark, releaseMark } from "../../index-html.ts";
import { UpdateNotice } from "../../src/frame/update-notice.tsx";
import { browserUpdates, restoreDrafts, type Updates } from "../../src/frame/updates.ts";
import { DRAFT_THREAD, draftKey, ERRORS, SUCCESSES } from "../../src/sdk/keys.ts";
import { renderWithHost, testHost } from "../support/host.tsx";

afterEach(cleanup);

const DRAFT = { text: "half a thought", images: [], pastes: [] };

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
    for (const listener of listeners) listener();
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

  // spec: UI-1872
  test("stays and says so when what was typed does not fit", async () => {
    const { updates, page } = fakeUpdates();
    page.fails = true;
    const { host } = open(updates, served("bb"));
    await userEvent.setup().click(screen.getByTestId("update-reload"));
    await waitFor(() => expect(host.window.get(ERRORS)[0]?.text).toContain("too large to keep"));
    page.fails = false;
    await userEvent.setup().click(screen.getByTestId("update-reload"));
    expect(page.reloads).toBe(1);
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

describe("the page's reload", () => {
  function browser(href: string) {
    const kept = new Map<string, string>();
    const steps: string[] = [];
    const shown: string[] = [];
    const page = document.implementation.createHTMLDocument();
    page.head.innerHTML = '<meta name="omfp-release" content="aa">';
    const updates = browserUpdates({
      document: page,
      location: { href, replace: (url) => void steps.push(String(url)) },
      history: { state: null, replaceState: (_state, _title, url) => void shown.push(String(url)) },
      storage: { setItem: (key, value) => void kept.set(key, value) },
      takeOver: async () => void steps.push("take over"),
    });
    const storage = {
      getItem: (key: string) => kept.get(key) ?? null,
      removeItem: (key: string) => void kept.delete(key),
    };
    return { updates, steps, shown, storage };
  }

  // spec: UI-1871, UI-1872
  test("lets the new worker in, opens the same place past the cache, and brings the drafts along once", async () => {
    const { updates, steps, storage } = browser("https://omfp.example/app/w/v?full=1&previous=#thread=t1");
    expect(updates).toMatchObject({ mark: "aa", previous: true, arrived: false });
    const before = testHost().host;
    before.window.set(draftKey("t1"), DRAFT);
    before.window.set(draftKey("t2"), { text: "", images: [], pastes: [] });
    before.window.set(DRAFT_THREAD, { workspaceId: "w1" });
    await updates.reload(before);
    expect(steps).toEqual(["take over", "https://omfp.example/app/w/v?full=1&updated=1#thread=t1"]);

    const after = testHost().host;
    restoreDrafts(after, storage);
    expect(after.window.get(draftKey("t1"))).toEqual(DRAFT);
    expect(after.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1" });
    const later = testHost().host;
    restoreDrafts(later, storage);
    expect(later.window.get(draftKey("t1")).text).toBe("");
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
