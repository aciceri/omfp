/** L4: a window opening where the last one was (UI-1102). */

import { describe, expect, test } from "bun:test";
import { DRAFT_THREAD, SELECTED_THREAD } from "../../src/sdk/index.ts";
import { VIEW_CHOICES } from "../../src/sdk/keys.ts";
import { LAUNCHING } from "../../src/sdk/launch.ts";
import { followPlace, LAST_PLACE, OWN_PLACE, type Place, restorePlace } from "../../src/sdk/place.ts";
import type { KeyValueStorage } from "../../src/sdk/window-store.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { FakeClient, testHost } from "../support/host.tsx";

/** A `localStorage` shared by the windows of one test. */
function memoryStorage(): KeyValueStorage & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value) };
}

/** A window on `storage` following its place, as `main.tsx` opens one without launch parameters. */
function window(storage: KeyValueStorage) {
  const test = testHost(new FakeClient(), { storage });
  restorePlace(test.host);
  followPlace(test.host);
  return test;
}

describe("the window's place", () => {
  // spec: UI-1102
  test("the selected thread is kept and selected again by the next window, its shell waiting for its views", () => {
    const storage = memoryStorage();
    const first = window(storage);
    first.host.window.set(SELECTED_THREAD, "t1");
    expect(storage.items.get("omfp.lastPlace")).toBe('{"thread":"t1"}');
    const next = window(storage);
    expect(next.host.window.get(SELECTED_THREAD)).toBe("t1");
    expect(next.host.window.get(LAUNCHING)).toBe(true);
    next.client.connected();
    next.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "Old", "w1")] });
    next.flush();
    expect(next.host.window.get(SELECTED_THREAD)).toBe("t1");
  });

  // spec: UI-1102
  test("a thread selected before the window follows its place, as a launch selects one, is kept at once", () => {
    const storage = memoryStorage();
    const test = testHost(new FakeClient(), { storage });
    test.host.window.set(SELECTED_THREAD, "t7");
    followPlace(test.host);
    expect(storage.items.get("omfp.lastPlace")).toBe('{"thread":"t7"}');
  });

  // spec: UI-1102
  test("a draft thread's workspace opens its draft again once the index lists it", () => {
    const storage = memoryStorage();
    const first = window(storage);
    first.host.window.set(DRAFT_THREAD, { workspaceId: "w1" });
    expect(storage.items.get("omfp.lastPlace")).toBe('{"workspace":"w1"}');
    // Leaving the draft for nothing keeps the last place.
    first.host.window.set(DRAFT_THREAD, undefined);
    expect(storage.items.get("omfp.lastPlace")).toBe('{"workspace":"w1"}');
    const next = window(storage);
    expect(next.host.window.get(DRAFT_THREAD)).toBeUndefined();
    next.client.connected();
    next.client.index({ workspaces: [workspace("w1")] });
    next.flush();
    expect(next.host.window.get(DRAFT_THREAD)?.workspaceId).toBe("w1");
    expect(next.host.window.get(SELECTED_THREAD)).toBeUndefined();
  });

  // spec: UI-1102
  test("the restored draft thread keeps the view it showed", () => {
    const storage = memoryStorage();
    const first = window(storage);
    first.host.window.set(DRAFT_THREAD, { workspaceId: "w1" });
    first.host.window.set(VIEW_CHOICES, { threads: [], draft: "review" });
    const next = window(storage);
    next.client.connected();
    next.client.index({ workspaces: [workspace("w1")] });
    next.flush();
    expect(next.host.window.get(DRAFT_THREAD)?.workspaceId).toBe("w1");
    expect(next.host.window.get(VIEW_CHOICES).draft).toBe("review");
  });

  // spec: UI-1102
  test("a thread or workspace the daemon no longer has opens nothing", () => {
    const storage = memoryStorage();
    storage.setItem("omfp.lastPlace", '{"thread":"gone"}');
    const gone = window(storage);
    gone.client.connected();
    gone.client.index({ workspaces: [workspace("w1")], threads: [] });
    gone.flush();
    expect(gone.host.window.get(SELECTED_THREAD)).toBeUndefined();
    expect(gone.host.window.get(LAUNCHING)).toBe(false);
    storage.setItem("omfp.lastPlace", '{"workspace":"nope"}');
    const missing = window(storage);
    missing.client.connected();
    missing.client.index({ workspaces: [workspace("w1")] });
    missing.flush();
    expect(missing.host.window.get(DRAFT_THREAD)).toBeUndefined();
    expect(missing.host.window.get(LAUNCHING)).toBe(false);
    // Something that is no place is no place.
    storage.setItem("omfp.lastPlace", '{"thread":""}');
    expect(window(storage).host.window.get(LAST_PLACE)).toBeUndefined();
  });

  // spec: UI-2111
  test("two windows on one storage each reload on their own place; a third opens on the last one", () => {
    const storage = memoryStorage();
    const open = (own: KeyValueStorage) => {
      const test = testHost(new FakeClient(), { storage });
      restorePlace(test.host, own);
      followPlace(test.host, own);
      return test.host.window;
    };
    const [left, right] = [memoryStorage(), memoryStorage()];
    open(left).set(SELECTED_THREAD, "t1");
    open(right).set(SELECTED_THREAD, "t2");
    expect(open(memoryStorage()).get(SELECTED_THREAD)).toBe("t2");
    expect(open(left).get(SELECTED_THREAD)).toBe("t1");
    expect(open(right).get(SELECTED_THREAD)).toBe("t2");
    // What does not parse as a place is none.
    for (const broken of ["{", '{"thread":""}', "null"]) {
      left.setItem(OWN_PLACE, broken);
      expect(open(left).get(SELECTED_THREAD)).toBe("t2");
    }
  });

  // spec: UI-2112
  test("each new place is told once, the one the window opens on first", () => {
    const told: Place[] = [];
    const { host } = testHost(new FakeClient(), { storage: memoryStorage() });
    host.window.set(DRAFT_THREAD, { workspaceId: "w1" });
    const stop = followPlace(host, undefined, (place) => told.push(place));
    host.window.set(DRAFT_THREAD, { workspaceId: "w1" });
    host.window.set(SELECTED_THREAD, "t1");
    host.window.set(SELECTED_THREAD, "t2");
    stop();
    host.window.set(SELECTED_THREAD, "t3");
    expect(told).toEqual([{ workspace: "w1" }, { thread: "t1" }, { thread: "t2" }]);
  });
});
