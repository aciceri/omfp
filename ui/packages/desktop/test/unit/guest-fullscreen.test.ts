/** A kept page may receive a fullscreen exit before Chromium sets its fullscreen element (UI-1725). */
import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const preload = readFileSync(new URL("../../src/shell/guest-preload.cjs", import.meta.url), "utf8");

/** Exercise the actual isolated preload with the two event sources under separate control. */
function guest() {
  const page = new EventEmitter();
  const ipc = new EventEmitter();
  let active = false;
  let exits = 0;
  runInNewContext(preload, {
    require(name: string) {
      if (name !== "electron") throw new Error(`The guest fixture only supplies electron, requested ${name}`);
      return {
        ipcRenderer: {
          on: ipc.on.bind(ipc),
          sendSync: () => ({ transport: "main", scripts: [] }),
        },
        webFrame: { setVisualZoomLevelLimits() {} },
      };
    },
    window: { addEventListener: page.on.bind(page) },
    document: {
      get fullscreenElement() {
        return active ? {} : null;
      },
      async exitFullscreen() {
        exits++;
        active = false;
      },
    },
  });
  return {
    request: (requested: boolean) => ipc.emit("omfp:exit-fullscreen", {}, requested),
    enter: () => {
      active = true;
      page.emit("fullscreenchange", { isTrusted: true });
    },
    count: () => exits,
  };
}

// spec: UI-1725
test("an early fullscreen exit takes effect on entry and leaves the next session alone", async () => {
  const g = guest();
  g.request(true);
  expect(g.count()).toBe(0);
  g.enter();
  expect(g.count()).toBe(1);
  g.request(false);
  g.enter();
  await Promise.resolve();
  expect(g.count()).toBe(1);
  g.request(true);
  expect(g.count()).toBe(2);
});

// spec: UI-1725
test("an exit cancelled before the page enters cannot end a later fullscreen", () => {
  const g = guest();
  g.request(true);
  g.request(false);
  g.enter();
  expect(g.count()).toBe(0);
});
