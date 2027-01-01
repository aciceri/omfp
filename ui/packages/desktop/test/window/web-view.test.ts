/**
 * The widgets' web pages in the Electron window (UI-682..UI-698, UI-1007, UI-791): a widget (`fixtures/
 * web-view-widget.tsx`) shows a local test page through the kit's `WebView`, and the test drives the window's page and
 * the widget's page over CDP (Chromium's `--remote-debugging-port=0`, a test-only switch), and the agents' relay
 * through the daemon (`@omfp/browser`, `connect: "desktop"`).
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server, Subprocess } from "bun";
import { Browser } from "../../../browser/src/browser.ts";
import { Cdp as BrowserCdp } from "../../../browser/src/cdp.ts";
import { type Daemon, startDaemon } from "../../../daemon/src/kernel/daemon.ts";
import { Connection } from "../../src/remote.ts";
import {
  type Cdp,
  cdp,
  isolated,
  LINUX,
  onVirtualDisplay,
  shellCommand,
  temporary,
  until,
  userClick,
  WEB,
} from "./harness.ts";

onVirtualDisplay();

const PAGE_SCRIPT = `
  window.__pageScriptRan = true;
  window.__sawInjectedFirst = !!window.__testInjected;
  addEventListener("DOMContentLoaded", () => {
    const out = document.getElementById("out");
    document.getElementById("button").addEventListener("click", () => { out.textContent = "clicked"; });
    const video = document.getElementById("video");
    if (video) {
      window.fullscreenChanges = [];
      // A guest cannot trap the user in fullscreen by canceling the key.
      window.swallowEscape = (event) => {
        if (event.key === "Escape") event.preventDefault();
      };
      addEventListener("keydown", window.swallowEscape, true);
      document.addEventListener("fullscreenchange", () => {
        window.fullscreenChanges.push(document.fullscreenElement?.id ?? null);
      });
      document.getElementById("fullscreen").addEventListener("click", async (event) => {
        window.fullscreenClick = { trusted: event.isTrusted, active: navigator.userActivation.isActive };
        try {
          await video.requestFullscreen();
          window.fullscreenResult = "entered";
        } catch (error) {
          window.fullscreenResult = String(error);
        }
      });
    }
    document.getElementById("push").addEventListener("click", () => history.pushState({}, "", "/pushed"));
    document.getElementById("popup").addEventListener("click", () => {
      window.popped = window.open("/two", "login", "popup,width=400,height=300");
      out.textContent = "popup " + (window.popped ? "returned a window" : "null");
    });
  });`;

/** The widget's script (UI-687): what the webbrowser widget's adblock, userstyles and control scripts do. */
const SCRIPT = `(() => {
  if (window.__testInjected) return;
  window.__testInjected = { href: location.href, top: window === top, readyState: document.readyState, pageRanBefore: !!window.__pageScriptRan };
  if (window.omfp) {
    addEventListener("keydown", (event) => {
      if (event.ctrlKey && event.key === "l") window.omfp.post({ type: "top-shortcut" });
    });
    window.omfp.listen((message) => {
      if (message.type === "ping") window.omfp.post({ type: "pong", href: location.href });
    });
    window.omfp.post({ type: "hello", top: window === top, href: location.href });
  }
})();`;

function page(port: number, title: string, body: string): Response {
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>` +
      `<script nonce="test">${PAGE_SCRIPT}</script></head><body>` +
      `<h1>${title}</h1><p><button id="button">Click me</button> <button id="push">push</button> ` +
      `<button id="popup">popup</button></p><p id="out">-</p>` +
      `<p><a id="link" href="/two">a link</a> <a id="blank" href="/three" target="_blank">blank</a> ` +
      `<a id="download" href="/notes.txt" download>download</a></p>${body}</body></html>`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'self'; script-src 'nonce-test'; frame-src http://localhost:${port}`,
      },
    },
  );
}

let pages: Server<undefined>;
let daemon: Daemon;
let shell: Subprocess;
let window: Cdp;
let main: Cdp;
let home: { path: string; dispose(): void };
let devtools: number;
let threadId: string;

beforeAll(async () => {
  pages = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      const port = pages.port ?? 0;
      if (pathname === "/") {
        return page(
          port,
          "Test page",
          `<button id="fullscreen">Fullscreen video</button><video id="video" width="160" height="90"></video>` +
            `<iframe id="frame" src="http://localhost:${port}/frame"></iframe>`,
        );
      }
      if (pathname === "/notes.txt") return new Response("notes\n", { headers: { "content-type": "text/plain" } });
      return page(port, pathname.slice(1), "");
    },
  });
  home = temporary();
  daemon = await startDaemon({
    dataDir: join(home.path, "daemon"),
    home: join(home.path, "workspaces"),
    configDir: join(home.path, "config"),
    webDir: WEB,
  });
  const protocol = await Connection.open({ url: daemon.url, token: daemon.token }, "omfp/desktop-test");
  const workspace = (await protocol.call("workspaces.create", { name: "web" })) as { id: string };
  const thread = (await protocol.call("threads.create", { workspace: { id: workspace.id }, title: "Web" })) as {
    id: string;
  };
  threadId = thread.id;
  await protocol.call("views.mount", {
    workspaceId: workspace.id,
    id: "page",
    view: "web",
    code: readFileSync(join(import.meta.dir, "fixtures", "web-view-widget.tsx"), "utf8"),
    props: { url: `http://127.0.0.1:${pages.port}/`, scripts: [SCRIPT], windows: true },
  });
  protocol.close();
  const base = daemon.url.replace(/^ws:/, "http:").replace(/api\/ws$/, "");
  const data = join(home.path, "desktop");
  shell = Bun.spawn(
    shellCommand(
      [
        "desktop",
        "--connect",
        base,
        "--token",
        daemon.token,
        "--data-dir",
        data,
        "--thread",
        thread.id,
        "--view",
        "web",
      ],
      ["--remote-debugging-port=0", "--inspect=127.0.0.1:0", "--use-fake-device-for-media-stream"],
      // One shell for the file's tests.
      "300s",
    ),
    { env: isolated(home.path), stdout: "pipe", stderr: "pipe" },
  );
  // Use the test-only main-process inspector for native window state, which the DOM cannot report.
  let inspector: string | undefined;
  void (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of shell.stderr as ReadableStream<Uint8Array>) {
      if (inspector !== undefined) continue;
      pending += decoder.decode(chunk, { stream: true });
      inspector = /Debugger listening on (ws:\/\/127\.0\.0\.1:[^\s]+)\s/.exec(pending)?.[1];
      pending = pending.slice(-4096);
    }
  })();
  main = await cdp(await until("the main-process inspector", () => inspector, 30_000));
  const active = join(data, "electron", "DevToolsActivePort");
  devtools = await until(
    "the DevTools port",
    () => existsSync(active) && Number(readFileSync(active, "utf8").split("\n")[0]),
    60_000,
  );
  window = await attach((target) => target.type === "page" && target.url.startsWith(base), "the window's page");
  if (process.platform === "darwin") {
    await nativeWindow(`(() => {
      win.testSettledFullscreen = win.isFullScreen();
      win.on('enter-full-screen', () => { win.testSettledFullscreen = true; });
      win.on('leave-full-screen', () => { win.testSettledFullscreen = false; });
    })()`);
  }
  // The widget's page and its frame loaded (UI-685's `onLoad`): the tests start on a page done navigating. The page
  // itself is checked too, with its scripts run: a load the widget heard is not proof enough of that.
  await until("the widget's page", async () => (await log()).some((line) => line.kind === "load"), 60_000);
  await until(
    "the widget's page loaded, its scripts run",
    async () => {
      const page = await guest();
      try {
        return await page.evaluate<boolean>(
          `document.readyState === "complete" && !!window.__testInjected && !!document.getElementById("push")`,
        );
      } finally {
        page.close();
      }
    },
    60_000,
  );
}, 120_000);

afterAll(async () => {
  main?.close();
  window?.close();
  shell?.kill("SIGTERM");
  await shell?.exited;
  await daemon?.stop();
  pages?.stop(true);
  home?.dispose();
});

type Target = { id: string; type: string; url: string; webSocketDebuggerUrl: string };

async function targets(): Promise<Target[]> {
  return (await fetch(`http://127.0.0.1:${devtools}/json/list`)).json() as Promise<Target[]>;
}

async function attach(match: (target: Target) => boolean, what: string): Promise<Cdp> {
  const target = await until(what, async () => (await targets()).find(match));
  return cdp(target.webSocketDebuggerUrl);
}

/** The widget's page (a `<webview>` guest) as it is now. */
async function guest(): Promise<Cdp> {
  const found = (await targets()).find(
    (target) => target.type === "webview" && target.url.includes(`127.0.0.1:${pages.port}`),
  );
  if (found === undefined) throw new Error("no widget page");
  return cdp(found.webSocketDebuggerUrl);
}

/** Evaluates in the widget's page as it is now, on a session of its own. */
async function inGuest<T>(expression: string): Promise<T> {
  const page = await guest();
  try {
    return await page.evaluate<T>(expression);
  } finally {
    page.close();
  }
}

/** The widget's log: one `{ kind, value }` per callback. */
async function log(): Promise<{ kind: string; value: unknown }[]> {
  const text = await window.evaluate<string>(`document.querySelector("[data-test-log]")?.textContent ?? ""`);
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { kind: string; value: unknown });
}

/**
 * The value of the first `kind` entry of the widget's log, from entry `from` on, that `test` accepts, once there is
 * one (`undefined` for an entry without a value: `load`, `css`, `popup-close`).
 */
async function logged(kind: string, test: (value: unknown) => boolean = () => true, from = 0): Promise<unknown> {
  const entry = await until(`a ${kind} in the widget's log`, async () =>
    (await log()).slice(from).find((line) => line.kind === kind && test(line.value)),
  );
  return entry.value;
}

/** A field of a logged value. */
const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
const ends = (key: string, suffix: string) => (value: unknown) => String(field(value, key) ?? "").endsWith(suffix);

const press = (name: string) => window.evaluate(`document.querySelector('[data-test="${name}"]').click()`, true);

/** With a native virtual key code, CDP forwards through Chromium's browser keyboard handler, not just to the DOM. */
async function keypress(page: Cdp, key: "l" | "x", modifiers = 0, autoRepeat = false): Promise<void> {
  const fields = {
    key,
    code: `Key${key.toUpperCase()}`,
    windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0),
    nativeVirtualKeyCode: LINUX ? key.charCodeAt(0) : key === "x" ? 7 : 37,
    modifiers,
  };
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", autoRepeat, ...fields });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...fields });
}

const nextViewReport = () =>
  window.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))");

// spec: UI-682, UI-687
test("the widget's scripts run first in the page's top frame, under its CSP, and talk with the widget", async () => {
  const page = await guest();
  const top = await page.evaluate<{ readyState: string; pageRanBefore: boolean; top: boolean }>(
    "window.__testInjected",
  );
  expect(top).toMatchObject({ readyState: "loading", pageRanBefore: false, top: true });
  expect(await page.evaluate("window.__sawInjectedFirst")).toBe(true);
  // A frame of another site gets neither the scripts nor the channel (its page loaded with the top one's).
  const frame = await attach((target) => target.type === "iframe" && target.url.includes("localhost"), "the frame");
  expect(await frame.evaluate("[typeof window.__testInjected, typeof window.omfp]")).toEqual([
    "undefined",
    "undefined",
  ]);
  frame.close();
  // window.omfp.post → onMessage; the handle's post → window.omfp.listen.
  await logged("message", (value) => field(value, "type") === "hello" && field(value, "top") === true);
  await press("post");
  await logged("message", (value) => field(value, "type") === "pong");
  expect((await log()).filter((entry) => entry.kind === "message" && field(entry.value, "top") === false)).toEqual([]);
  page.close();
}, 60_000);

/** Evaluate in Electron's main process, where the inspector exposes `require`. */
async function inspectMain<T>(expression: string): Promise<T> {
  const { result, exceptionDetails } = await main.send<{ result: { value: T }; exceptionDetails?: unknown }>(
    "Runtime.evaluate",
    { expression, includeCommandLineAPI: true, returnByValue: true },
  );
  if (exceptionDetails) throw new Error(`main process: ${JSON.stringify(exceptionDetails)}`);
  return result.value;
}

/** The shell's own BrowserWindow, independent of the compositor's sizing and the page's DOM state. */
function nativeWindow<T>(operation: string): Promise<T> {
  return inspectMain(`((win) => ${operation})(require("electron").BrowserWindow.getAllWindows()[0])`);
}

const nativeFullscreen = () => nativeWindow<boolean>("win.isFullScreen()");

// On macOS, the native style mask can change before AppKit finishes the transition. A second request can
// still be queued (and another HTML fullscreen request can be ignored) until the matching native event.
const nativeFullscreenIs = (expected: boolean) =>
  nativeWindow<boolean>(
    `win.isFullScreen() === ${expected}${process.platform === "darwin" ? ` && win.testSettledFullscreen === ${expected}` : ""}`,
  );

async function exitNativeFullscreen(): Promise<void> {
  if (!(await nativeFullscreenIs(false))) {
    await nativeWindow("win.setFullScreen(false)");
    await until("the native window to finish leaving fullscreen", () => nativeFullscreenIs(false));
  }
}

async function enterVideoFullscreen(page: Cdp): Promise<void> {
  const at = await page.evaluate<{ x: number; y: number }>(
    `(() => { const b = document.getElementById("fullscreen").getBoundingClientRect();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`,
  );
  for (const type of ["mousePressed", "mouseReleased"]) {
    await page.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
  }
  expect(await page.evaluate("window.fullscreenClick")).toEqual({ trusted: true, active: true });
  expect(
    await until(
      "the guest's fullscreen request to finish",
      () => page.evaluate<string>("window.fullscreenResult"),
      5000,
    ),
  ).toBe("entered");
  await until("the native window to enter fullscreen", () => nativeFullscreenIs(true));
}

// spec: UI-1612
test("a click makes a guest video fullscreen, but the page cannot enter fullscreen without activation", async () => {
  const page = await guest();
  const size = `({ width: innerWidth, height: innerHeight })`;
  type Size = { width: number; height: number };
  try {
    const video = `document.getElementById("video")`;
    const before = await page.evaluate<Size>(size);
    expect(await page.evaluate(`${video}.requestFullscreen().then(() => "entered", (error) => error.name)`)).toBe(
      "TypeError",
    );
    expect(await page.evaluate("window.fullscreenChanges")).toEqual([]);
    await enterVideoFullscreen(page);
    await until("the guest's fullscreenchange event", () =>
      page.evaluate<boolean>(`window.fullscreenChanges.length === 1`),
    );
    expect(await page.evaluate("window.fullscreenChanges")).toEqual(["video"]);
    expect(await page.evaluate(`document.fullscreenElement === ${video}`)).toBe(true);
    await until("the video to fill the window", async () => {
      const bounds = await page.evaluate<Size & { x: number; y: number }>(`${video}.getBoundingClientRect().toJSON()`);
      const { width, height } = await window.evaluate<Size>(size);
      // Fractional display scaling can round the guest's bounds and the window's viewport differently.
      return (
        bounds.x === 0 && bounds.y === 0 && Math.abs(bounds.width - width) <= 1 && Math.abs(bounds.height - height) <= 1
      );
    });
    expect(await window.evaluate(`document.fullscreenElement?.tagName`)).toBe("WEBVIEW");
    // The guest must also be on top outside its usual slot (at the window's upper-left corner).
    expect(await window.evaluate(`document.elementFromPoint(5, 5) === document.fullscreenElement`)).toBe(true);
    for (const type of ["rawKeyDown", "keyUp"]) {
      await page.send("Input.dispatchKeyEvent", {
        type,
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
        // Without a native code, CDP skips Chromium's browser-level shortcuts.
        nativeVirtualKeyCode: process.platform === "darwin" ? 53 : 27,
      });
    }
    await until("Escape to exit fullscreen", () => page.evaluate<boolean>(`window.fullscreenChanges.length === 2`));
    expect(await page.evaluate("window.fullscreenChanges")).toEqual(["video", null]);
    expect(await page.evaluate("document.fullscreenElement === null")).toBe(true);
    await until("the native window to leave fullscreen", () => nativeFullscreenIs(false));
    await until("the guest's original size", async () => {
      const { width, height } = await page.evaluate<Size>(size);
      return (
        width === before.width &&
        height === before.height &&
        (await window.evaluate("document.fullscreenElement === null"))
      );
    });
  } finally {
    // The following tests share this guest and shell.
    await page
      .evaluate(`(() => {
      removeEventListener("keydown", window.swallowEscape, true);
      if (document.fullscreenElement) return document.exitFullscreen();
    })()`)
      .catch(() => {});
    try {
      await exitNativeFullscreen();
    } finally {
      page.close();
    }
  }
}, 60_000);

// spec: UI-1611
test("a native shortcut reaches only the owning widget while a cross-origin child has focus", async () => {
  const from = (await log()).length;
  const frame = await attach((target) => target.type === "iframe" && target.url.includes("localhost"), "the frame");
  const page = await guest();
  let optedOut = false;
  let changed = false;
  try {
    // Reproduce floating panel chrome: the panel's resize handle is a sibling covering the guest's bottom corner.
    await window.evaluate(`{
      const view = document.querySelector('[data-shortcuts]');
      const panel = view.parentElement;
      panel.id = 'shortcut-test-frame';
      panel.classList.add('omfp-floating-widget');
      const style = document.createElement('style');
      style.id = 'shortcut-test-frame-style';
      style.textContent = '#shortcut-test-frame { all: revert; }';
      document.head.append(style);
      const { right, bottom } = view.getBoundingClientRect();
      const resize = document.createElement('div');
      resize.className = 'omfp-floating-file__resize';
      resize.style.cssText = 'position:fixed;inset:auto;z-index:10;width:12px;height:12px;left:' + (right - 12) + 'px;top:' + (bottom - 12) + 'px';
      panel.append(resize);
      if (document.elementFromPoint(right - 2, bottom - 2) !== resize) throw new Error('resize corner is not above the guest');
    }`);
    await press("focus");
    await frame.evaluate(`{
      const input = document.createElement('input');
      document.body.append(input);
      input.focus();
      window.keys = [];
      input.addEventListener('keydown', (event) => window.keys.push([event.key, event.ctrlKey, event.isTrusted]));
    }`);
    await until("the child frame focused", () => page.evaluate(`document.activeElement?.id === "frame"`));
    expect(await frame.evaluate("[typeof window.__testInjected, typeof window.omfp]")).toEqual([
      "undefined",
      "undefined",
    ]);
    await frame.evaluate(
      `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "l", ctrlKey: true }))`,
    );
    const received = () => frame.evaluate<[string, boolean, boolean][] | undefined>("window.keys");
    const shortcuts = async () => (await log()).slice(from).filter((entry) => entry.kind === "shortcut");
    const control = 2;
    const shift = 8;
    await keypress(page, "x");
    await until("an unrelated trusted key in the child", async () => (await received())?.length === 2);
    await keypress(page, "l", control | shift);
    await until("a different chord in the child", async () => (await received())?.length === 3);
    await keypress(page, "l", control);
    await until("the widget's address shortcut", async () => (await shortcuts()).length > 0, 4_000);
    await keypress(page, "l", control, true);
    await keypress(page, "x");
    await until("the sentinel after the repeat", async () => (await received())?.at(-1)?.[0] === "x");
    expect(await received()).toEqual([
      ["l", true, false],
      ["x", false, true],
      ["l", true, true],
      ["x", false, true],
    ]);
    expect(await shortcuts()).toEqual([{ kind: "shortcut", value: "address" }]);

    // Cover the still-focused guest without moving focus. The key must pass through rather than reach the widget.
    await window.evaluate(`{
      const cover = document.createElement('div');
      cover.id = 'shortcut-cover';
      cover.style.cssText = 'position:fixed;inset:0;z-index:2147483647';
      document.body.append(cover);
    }`);
    await nextViewReport();
    await keypress(page, "l", control);
    await until("the shortcut in the covered child", async () => (await received())?.length === 5);
    await window.evaluate(`document.getElementById('shortcut-cover').remove()`);
    // Updating or removing the registration leaves this document and its child in place.
    await press("change-shortcut");
    changed = true;
    await until("changed shortcut rendered", () =>
      window.evaluate(`document.querySelector('[data-shortcuts]')?.dataset.shortcuts.includes('changed') === true`),
    );
    await nextViewReport();
    await page.evaluate(`document.getElementById('button').focus()`);
    await keypress(page, "l", control);
    await logged("shortcut", (value) => value === "changed", from);
    expect((await log()).slice(from).some((entry) => field(entry.value, "type") === "top-shortcut")).toBe(false);
    await frame.evaluate(`document.querySelector('input').focus()`);
    await until("the child frame focused again", () => page.evaluate(`document.activeElement?.id === "frame"`));
    await press("shortcuts");
    optedOut = true;
    await until("shortcut opt-out rendered", () => window.evaluate(`!document.querySelector('[data-shortcuts]')`));
    await nextViewReport();
    await keypress(page, "l", control);
    await until("the shortcut in the opted-out child", async () => (await received())?.length === 6);
    expect(await shortcuts()).toEqual([
      { kind: "shortcut", value: "address" },
      { kind: "shortcut", value: "changed" },
    ]);
  } finally {
    if (changed) await press("change-shortcut");
    if (optedOut) await press("shortcuts");
    await window.evaluate(`{
      document.getElementById('shortcut-cover')?.remove();
      const panel = document.getElementById('shortcut-test-frame');
      panel?.querySelector('.omfp-floating-file__resize')?.remove();
      panel?.classList.remove('omfp-floating-widget');
      panel?.removeAttribute('id');
      document.getElementById('shortcut-test-frame-style')?.remove();
    }`);
    await press("blur");
    frame.close();
    page.close();
  }
});

// spec: UI-1610
test("pinch magnifies around the pointer without reflow, and scrolling pans the magnified web view", async () => {
  const page = await guest();
  // The CDP touchpad pinch begins at the window origin, regardless of its update coordinates.
  const style = await window.evaluate<string>(`(() => {
    const slot = document.querySelector("webview").closest("[data-omfp-web-view]");
    const style = slot.style.cssText;
    slot.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;z-index:2147483647";
    return style;
  })()`);
  const x = 120;
  const y = 100;
  const point = { x, y };
  const pinch = (scaleFactor: number) =>
    window.send("Input.synthesizePinchGesture", { ...point, scaleFactor, gestureSourceType: "mouse" });
  const wheel = (deltaY: number, modifiers = 0) =>
    window.send("Input.dispatchMouseEvent", { ...point, type: "mouseWheel", modifiers, deltaY, deltaX: 0 });
  const readBox = () =>
    window.evaluate<{ x: number; y: number; width: number }>(`(() => {
      const {x, y, width} = document.querySelector("webview").getBoundingClientRect();
      return {x, y, width};
    })()`);
  const layout = () => page.evaluate("[innerWidth, innerHeight, devicePixelRatio, scrollX, scrollY]");
  try {
    await until("the guest filled the test window", () =>
      page.evaluate<boolean>("innerWidth > 200 && innerHeight > 200"),
    );
    const initial = await readBox();
    const before = await layout();
    const desktop = await window.evaluate("[devicePixelRatio, visualViewport.scale]");

    await pinch(2);
    let lastWidth = initial.width;
    const enlarged = await until(
      "the guest magnified",
      async () => {
        const box = await readBox();
        // The last pinch delta can still be in the guest-to-embedder IPC queue.
        const stable = box.width === lastWidth;
        lastWidth = box.width;
        return stable && box.width > initial.width * 1.5 && box;
      },
      5_000,
    );
    const scale = enlarged.width / initial.width;
    expect((x - enlarged.x) / scale).toBeCloseTo(x - initial.x, 0);
    expect((y - enlarged.y) / scale).toBeCloseTo(y - initial.y, 0);
    expect(await layout()).toEqual(before);
    expect(await window.evaluate("[devicePixelRatio, visualViewport.scale]")).toEqual(desktop);

    await wheel(80);
    const panned = await until(
      "two-finger scroll panned the magnified surface",
      async () => {
        const box = await readBox();
        return box.y < enlarged.y && box;
      },
      5_000,
    );
    expect(panned.width).toBe(enlarged.width);
    expect(await layout()).toEqual(before);

    await page.evaluate(`window.addEventListener("pointermove", (event) => {
      window.__zoomHit = [event.clientX, event.clientY];
    })`);
    // The style changes before Chromium publishes the corresponding compositor hit-test data.
    await until(
      "the magnified guest received the pointer at the panned coordinates",
      async () => {
        await window.send("Input.dispatchMouseEvent", { ...point, type: "mouseMoved" });
        const hit = await page.evaluate<[number, number] | undefined>("window.__zoomHit");
        return (
          hit !== undefined &&
          Math.abs(hit[0] - (x - panned.x) / scale) < 2 &&
          Math.abs(hit[1] - (y - panned.y) / scale) < 2
        );
      },
      5_000,
    );
    await window.evaluate(`document.querySelector("webview").closest("[data-omfp-web-view]").addEventListener(
      "omfp-web-view-menu", (event) => {
        window.__zoomMenu = [event.detail.x, event.detail.y];
        event.stopImmediatePropagation();
      }, { capture: true, once: true });`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await window.send("Input.dispatchMouseEvent", { ...point, type, button: "right", clickCount: 1 });
    }
    const menu = await until(
      "the guest reported a context menu",
      () => window.evaluate<[number, number]>("window.__zoomMenu"),
      5_000,
    );
    expect(Math.abs(menu[0] - x)).toBeLessThanOrEqual(3);
    expect(Math.abs(menu[1] - y)).toBeLessThanOrEqual(3);

    await pinch(0.25);
    await until(
      "the guest returned to its original scale",
      async () => (await readBox()).width === initial.width,
      5_000,
    );
    expect(await readBox()).toEqual(initial);
    await wheel(-100, 2);
    const stepped = await until(
      "Ctrl+wheel magnified by one step",
      async () => {
        const box = await readBox();
        return box.width > initial.width && box;
      },
      5_000,
    );
    expect(stepped.width).toBeLessThanOrEqual(initial.width * 1.21);
    expect(await layout()).toEqual(before);

    await page.evaluate(`document.getElementById("video").requestFullscreen()`, true);
    await until("the guest entered fullscreen", nativeFullscreen, 5_000);
    await page.evaluate(`window.addEventListener("wheel", (event) => {
      if (event.isTrusted && event.deltaY) window.__zoomFullscreenWheel = { prevented: event.defaultPrevented };
    })`);
    await page.send("Input.dispatchMouseEvent", { ...point, type: "mouseWheel", deltaY: 40, deltaX: 0 });
    expect(
      await until(
        "the fullscreen page received a wheel event",
        () => page.evaluate<{ prevented: boolean } | undefined>("window.__zoomFullscreenWheel"),
        5_000,
      ),
    ).toEqual({ prevented: false });
    await page.evaluate("document.exitFullscreen()");
    await until("the guest left fullscreen", async () => !(await nativeFullscreen()), 5_000);
  } finally {
    await page.evaluate("document.fullscreenElement && document.exitFullscreen()").catch(() => {});
    if (await nativeFullscreen()) await nativeWindow("win.setFullScreen(false)");
    page.close();
    await window.evaluate(`(() => {
      const view = document.querySelector("webview");
      view.closest("[data-omfp-web-view]").style.cssText = ${JSON.stringify(style)};
      return new Promise((done) => {
        view.addEventListener("did-finish-load", () => done(true), { once: true });
        view.reload();
      });
    })()`);
  }
}, 30_000);

// spec: UI-1231, UI-1232
test("the window's title follows its thread's, and the window reports it to the daemon", async () => {
  const protocol = await Connection.open({ url: daemon.url, token: daemon.token }, "omfp/desktop-test");
  try {
    // What the shell gave the page and what the daemon answers agents, which is the window's title.
    const titled = (title: string) =>
      until(`the title ${title}`, async () => {
        const given = await window.evaluate<{ title: string } | null>("window.omfpDesktop ?? null");
        const { windows } = (await protocol.call("windows.list", {})) as {
          windows: { threadId: string | null; desktop: { title: string } | null }[];
        };
        const reported = windows.find((entry) => entry.threadId === threadId)?.desktop?.title;
        return given?.title === title && reported === title && (await window.evaluate<string>("document.title"));
      });
    expect(await titled("Web — omfp · 1")).toBe("Web — omfp");
    await protocol.call("threads.update", { threadId, title: "Pages" });
    expect(await titled("Pages — omfp · 1")).toBe("Pages — omfp");
    await protocol.call("threads.update", { threadId, title: "Web" });
    await titled("Web — omfp · 1");
  } finally {
    protocol.close();
  }
}, 60_000);

// spec: UI-685, UI-670
test("the widget follows the page's navigations and loads, and moves it back and forward", async () => {
  const page = await guest();
  await logged("load");
  await page.evaluate(`document.getElementById("push").click()`, true);
  await logged("navigate", ends("url", "/pushed"));
  const left = (await log()).length;
  await page.evaluate(`document.getElementById("link").click()`, true);
  const two = await logged("navigate", ends("url", "/two"));
  expect(field(two, "canGoBack")).toBe(true);
  // Its load, reported apart, so that the next one is the reload's.
  await logged("load", undefined, left);
  // The widget's URL is still `/`: a change elsewhere in omfp's page loads nothing. A reload, handed to the view after
  // whatever that change would have asked of it, shows where the page is.
  await press("tick");
  await until("the tick", () => window.evaluate<boolean>(`!!document.querySelector("[data-test-tick]")`));
  const mark = (await log()).length;
  await press("reload");
  await logged("load", undefined, mark);
  expect(await page.evaluate("location.pathname")).toBe("/two");
  page.close();
  await press("back");
  await until("the page back on /pushed", async () => (await inGuest("location.pathname")) === "/pushed");
  await press("forward");
  await until(
    "the page forward on /two",
    async () => (await inGuest(`document.readyState + " " + location.pathname`)) === "complete /two",
  );
  // The daemon's own pages never show in a widget (UI-671): the page's navigation there is cancelled, its loading over
  // with the page where it was.
  const now = await guest();
  await now.send("Page.enable");
  const stopped = now.next("Page.frameStoppedLoading");
  await now.evaluate(`location.href = ${JSON.stringify(daemon.url.replace(/^ws:/, "http:").replace(/api\/ws$/, ""))}`);
  await stopped;
  expect(await now.evaluate("location.pathname")).toBe("/two");
  now.close();
  await press("back");
  await press("back");
  await until("the first page's address again", () =>
    inGuest<boolean>(`document.readyState === "complete" && location.pathname === "/"`),
  );
  // Only its address when the first step back was done before the second: that one loaded `/pushed` from the server, a
  // page of its own, and the next only changed its URL. The tests after this one need the first page itself: a new
  // document, told from this one by its mark (a load in the widget's log may still be the steps back's).
  await inGuest("void (window.__beforeReload = true)");
  await press("reload");
  await until("the first page itself, loaded anew", () =>
    inGuest<boolean>(
      `!window.__beforeReload && document.readyState === "complete" && location.pathname === "/" &&
        document.title === "Test page" && !!document.getElementById("frame")`,
    ),
  );
}, 60_000);

// spec: UI-696, UI-698, UI-1610, UI-1611
test("new windows go to the widget, and a popup keeps its opener in a view the widget adopts", async () => {
  const page = await guest();
  await userClick(page, "#blank");
  const blank = await logged("open", ends("url", "/three"));
  expect(field(blank, "userGesture")).toBe(true);
  expect(field(blank, "popup")).toBeUndefined();
  expect(await page.evaluate("location.pathname")).not.toBe("/three");
  // A script's windows without a user's gesture: to the widget, said so, and never a popup (UI-696, UI-698).
  const scripted = (await log()).length;
  await page.evaluate(`void window.open("/four"); void window.open("/five", "login", "popup,width=400,height=300")`);
  const four = await logged("open", ends("url", "/four"), scripted);
  const five = await logged("open", ends("url", "/five"), scripted);
  expect([field(four, "userGesture"), field(five, "userGesture"), field(five, "popup")]).toEqual([
    false,
    false,
    undefined,
  ]);
  // One click is one gesture: a window on its press uses it, another on its release has none.
  await page.evaluate(`(() => {
    const button = document.createElement("button");
    button.id = "twice";
    button.textContent = "twice";
    button.onmousedown = () => window.open("/six");
    button.onclick = () => window.open("/seven", "seven", "popup,width=400,height=300");
    document.body.prepend(button);
  })()`);
  const twice = (await log()).length;
  await userClick(page, "#twice");
  const six = await logged("open", ends("url", "/six"), twice);
  const seven = await logged("open", ends("url", "/seven"), twice);
  expect([field(six, "userGesture"), field(seven, "userGesture"), field(seven, "popup")]).toEqual([
    true,
    false,
    undefined,
  ]);
  // A cross-origin frame's popup, its input unseen by the shell, is taken as asked: a popup still.
  const frame = await attach((target) => target.type === "iframe" && target.url.endsWith("/frame"), "the frame");
  try {
    // The frame large enough for its button, in view, its button in view inside it, both laid out anew.
    const [left, top] = await page.evaluate<[number, number]>(`(async () => {
      const box = document.getElementById("frame");
      box.style.width = "400px";
      box.style.height = "300px";
      box.scrollIntoView({ block: "center" });
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const rect = box.getBoundingClientRect();
      return [rect.left + box.clientLeft, rect.top + box.clientTop];
    })()`);
    const [x, y] = await frame.evaluate<[number, number]>(`(async () => {
      const button = document.getElementById("popup");
      button.scrollIntoView({ block: "center" });
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const box = button.getBoundingClientRect();
      return [box.left + box.width / 2, box.top + box.height / 2];
    })()`);
    const framed = (await log()).length;
    for (const type of ["mousePressed", "mouseReleased"])
      await page.send("Input.dispatchMouseEvent", { type, x: left + x, y: top + y, button: "left", clickCount: 1 });
    const fromFrame = await logged("open", (value) => typeof field(value, "popup") === "string", framed);
    expect(field(fromFrame, "userGesture")).toBe(true);
    await until("the frame's popup open", () => frame.evaluate<boolean>("!!window.popped && !window.popped.closed"));
    await press("drop-popup");
    await until("the frame's popup closed", () => frame.evaluate<boolean>("window.popped.closed"));
  } finally {
    frame.close();
  }
  const clicked = (await log()).length;
  await userClick(page, "#popup");
  const request = await logged("open", (value) => typeof field(value, "popup") === "string", clicked);
  expect(String(field(request, "url"))).toEndWith("/two");
  expect(await page.evaluate(`document.getElementById("out").textContent`)).toBe("popup returned a window");
  // The adopted popup: its opener kept, its opener's scripts run, posting to the adopting `WebView`.
  const popup = await attach((target) => target.type === "page" && target.url.endsWith("/two"), "the popup");
  expect(await popup.evaluate("!!window.opener")).toBe(true);
  // Its scripts run at its document's start, which may come after the target shows its URL.
  await until("the popup's scripts", () => popup.evaluate<boolean>("window.__testInjected?.top === true"));
  await logged("popup-message", (value) => field(value, "type") === "hello", clicked);
  await logged("popup-navigate", ends("url", "/two"), clicked);
  await until("the adopted popup shown", () => popup.evaluate(`document.visibilityState === "visible"`));
  const markShortcut = (await log()).length;
  await nextViewReport();
  await press("popup-focus");
  await until("the adopted popup focused", () => popup.evaluate(`document.hasFocus()`), 4_000);
  await keypress(popup, "l", 2);
  expect(await logged("popup-shortcut", undefined, markShortcut)).toBe("popup-address");
  expect((await log()).slice(markShortcut).some((entry) => entry.kind === "shortcut")).toBe(false);
  await until("the popup has room for a pinch", () => popup.evaluate<boolean>("innerWidth > 20 && innerHeight > 20"));
  const desktop = await window.evaluate("[devicePixelRatio, visualViewport.scale]");
  const layout = await popup.evaluate("[innerWidth, innerHeight, devicePixelRatio]");
  await popup.send("Input.synthesizePinchGesture", { x: 20, y: 20, scaleFactor: 2, gestureSourceType: "mouse" });
  await until("the popup zoomed in", () => popup.evaluate<boolean>("visualViewport.scale > 1"));
  expect(await window.evaluate("[devicePixelRatio, visualViewport.scale]")).toEqual(desktop);
  expect(await popup.evaluate("[innerWidth, innerHeight, devicePixelRatio]")).toEqual(layout);
  // The opener closes it: the adopting `WebView` hears it.
  await page.evaluate("window.popped.close()");
  await logged("popup-close");
  popup.close();
  await press("drop-popup");
  // Another one, whose `WebView` goes away: its page closes with it, and its opener sees it closed.
  const mark = (await log()).length;
  await userClick(page, "#popup");
  await logged("popup-navigate", ends("url", "/two"), mark);
  await attach((target) => target.type === "page" && target.url.endsWith("/two"), "the second popup").then((p) =>
    p.close(),
  );
  await press("drop-popup");
  await until("the popup closed", () => page.evaluate<boolean>("window.popped.closed"));
  await until(
    "no popup page",
    async () => !(await targets()).some((target) => target.type === "page" && target.url.endsWith("/two")),
  );
  page.close();
}, 60_000);

// spec: UI-698, UI-685
test("a popup's posts wait for the WebView that adopts it, which finds text in its page and restyles it", async () => {
  const page = await guest();
  await press("hold");
  const mark = (await log()).length;
  await userClick(page, "#popup");
  await logged("open", (value) => typeof field(value, "popup") === "string", mark);
  // The popup's scripts ran, and posted their hello, before any `WebView` took it.
  const popup = await attach((target) => target.type === "page" && target.url.endsWith("/two"), "the held popup");
  await until("the popup's scripts", () => popup.evaluate<boolean>("window.__testInjected?.top === true"));
  await until("the popup loaded", () => popup.evaluate<boolean>(`document.readyState === "complete"`));
  expect((await log()).slice(mark).some((entry) => entry.kind.startsWith("popup-"))).toBe(false);
  await press("adopt");
  await logged("popup-message", (value) => field(value, "type") === "hello", mark);
  // It had loaded before: the adopting `WebView` hears that too.
  await logged("popup-load", undefined, mark);
  // The handle's find and insertCSS reach the adopted page too, once it shows and renders (a page not laid out on
  // screen finds nothing).
  await until("the popup shown", () => popup.evaluate<boolean>(`document.visibilityState === "visible"`));
  await popup.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))");
  await press("popup-find");
  expect(await logged("popup-found", undefined, mark)).toEqual({ matches: 1, active: 1 });
  await press("popup-css");
  await logged("popup-css", undefined, mark);
  expect(await popup.evaluate("getComputedStyle(document.body).borderTopColor")).toBe("rgb(4, 5, 6)");
  popup.close();
  await press("drop-popup");
  await press("hold");
  await until("the popup closed", () => page.evaluate<boolean>("window.popped.closed"));
  page.close();
}, 60_000);

// spec: UI-698
test("a popup taking the place of another shows there, and a new setup makes a new view of its page", async () => {
  const page = await guest();
  const visible = (target: Cdp) => target.evaluate<boolean>(`document.visibilityState === "visible"`);
  let mark = (await log()).length;
  await userClick(page, "#popup");
  await logged("popup-navigate", ends("url", "/two"), mark);
  const first = await attach((target) => target.type === "page" && target.url.endsWith("/two"), "the first popup");
  await until("the first popup shown", () => visible(first));
  first.close();
  // Another popup of the page: the same `WebView` adopts it in the same place.
  mark = (await log()).length;
  // (A button the user clicks: a popup needs a user's gesture, UI-698.)
  await page.evaluate(`(() => {
    const button = document.createElement("button");
    button.id = "second";
    button.textContent = "second";
    button.onclick = () => { window.second = window.open("/two?second", "other", "popup,width=400,height=300"); };
    document.body.prepend(button);
  })()`);
  await userClick(page, "#second");
  await logged("popup-navigate", ends("url", "/two?second"), mark);
  await until("the first popup closed", () => page.evaluate<boolean>("window.popped.closed"));
  const second = await attach((target) => target.type === "page" && target.url.endsWith("/two?second"), "the second");
  await until("the second popup shown", () => visible(second));
  second.close();
  // The `WebView` takes no messages any more: its popup closes, and a view of its own opens its URL without them.
  await press("popup-mute");
  await until("the second popup closed", () => page.evaluate<boolean>("window.second.closed"));
  const fresh = await attach(
    (target) => target.type === "webview" && target.url.endsWith("/two?second"),
    "a view of the popup's URL",
  );
  await until("its page loaded", () => fresh.evaluate<boolean>(`document.readyState === "complete"`));
  expect(await fresh.evaluate("typeof window.omfp")).toBe("undefined");
  fresh.close();
  await press("drop-popup");
  await press("popup-mute");
  page.close();
}, 60_000);

// spec: UI-1007, UI-688
test("a right click in the page opens omfp's menu, and the widget hands the page the keys and takes them back", async () => {
  const page = await guest();
  const hasKeys = () => window.evaluate<boolean>(`document.activeElement?.tagName === "WEBVIEW"`);
  const reported = async () => (await log()).findLast((entry) => entry.kind === "focus")?.value === true;
  await press("blur");
  // Reported too (if the page ever had them): Electron drops the report of a focus lost and taken again before it.
  await until("the keys out of the page", async () => !(await hasKeys()) && !(await reported()));
  // To the page and back, each step reported anew, before a menu moves the focus on its own.
  for (const [name, focused] of [
    ["focus", true],
    ["blur", false],
  ] as const) {
    const from = (await log()).length;
    await press(name);
    await logged("focus", (value) => value === focused, from);
    expect(await hasKeys()).toBe(focused);
  }
  // So do a click in the page and one in omfp (UI-688).
  const given = (await log()).length;
  await userClick(page, "#out");
  await logged("focus", (value) => value === true, given);
  const taken = (await log()).length;
  await userClick(window, '[data-test="tick"]');
  await logged("focus", (value) => value === false, taken);
  expect(await hasKeys()).toBe(false);
  const at = await page.evaluate<{ x: number; y: number }>(
    `(() => { const b = document.getElementById("link").getBoundingClientRect(); return { x: b.x + 5, y: b.y + 5 }; })()`,
  );
  for (const type of ["mousePressed", "mouseReleased"]) {
    await page.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "right", clickCount: 1 });
  }
  const menu = await logged("menu", (value) => typeof field(value, "link") === "string");
  expect(String(field(menu, "link"))).toEndWith("/two");
  expect(field(menu, "editable")).toBe(false);
  // omfp's page menu, which a click outside it closes (a pointer press: whether the keys reached the menu yet or are
  // still in the page the right click focused, as they come from the page's process apart from its report).
  const menuElement = `document.querySelector('[data-testid="context-menu"][data-target="page"]')`;
  await until("omfp's page menu", () => window.evaluate<boolean>(`!!${menuElement}`));
  await userClick(window, '[data-test="tick"]');
  await until("the menu closed", async () => !(await window.evaluate<boolean>(`!!${menuElement}`)));
  // The next tests start without the keys in the page. The right click's focus and the closed menu's, a frame later, may
  // still be on their way, or never reported: a last click in the page comes after both.
  await nextViewReport();
  await userClick(page, "#out");
  await until("the keys in the page after the menu", async () => (await hasKeys()) && (await reported()));
  await press("blur");
  await until("the keys out of the page again", async () => !(await hasKeys()) && !(await reported()));
  page.close();
}, 60_000);

// spec: UI-685
test("the widget finds text in the page and restyles it", async () => {
  await press("find");
  // The button of the page and the one of its cross-site frame.
  expect(await logged("found")).toEqual({ matches: 2, active: 1 });
  await press("css");
  await logged("css");
  const page = await guest();
  expect(await page.evaluate("getComputedStyle(document.body).borderTopColor")).toBe("rgb(1, 2, 3)");
  page.close();
}, 60_000);

// spec: UI-1006
// spec-platform: linux
// Use the real clipboard only on the test's private X server, not on the user's macOS session.
test.skipIf(!LINUX)(
  "the window's text menu copies selected text and pastes into the field of the right click",
  async () => {
    await window.send("Page.bringToFront");
    await window.evaluate(`(() => {
    const fixture = document.createElement('div');
    fixture.id = 'text-menu-fixture';
    fixture.style.cssText = 'position:fixed;left:8px;top:8px;z-index:10000;background:white';
    fixture.innerHTML = '<p>before selected words after</p><textarea>keep replace end</textarea>';
    document.body.append(fixture);
  })()`);
    const choose = async (selector: string, title: string) => {
      await window.evaluate(`(() => {
      const target = document.querySelector('#text-menu-fixture ${selector}');
      const { left, bottom } = target.getBoundingClientRect();
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: left, clientY: bottom }));
    })()`);
      // Use CDP's user gesture with the item's virtual click: the system clipboard is real, but this test does
      // not depend on native pointer routing between the window and the embedded web view.
      await until(
        `${title} menu item`,
        () =>
          window.evaluate<boolean>(
            `(() => {
      const item = [...document.querySelectorAll('[data-target="text"] [role="menuitem"]')]
        .find(node => node.textContent === ${JSON.stringify(title)});
      if (!item) return false;
      item.click();
      return true;
    })()`,
            true,
          ),
        5_000,
      );
      await until(
        `${title} closed the menu`,
        () => window.evaluate<boolean>(`!document.querySelector('[data-target="text"]')`),
        5_000,
      );
    };
    try {
      await window.evaluate(`navigator.clipboard.writeText('from clipboard')`, true);
      await window.evaluate(`(() => {
      const field = document.querySelector('#text-menu-fixture textarea');
      field.focus();
      field.setSelectionRange(5, 12);
    })()`);
      await choose("textarea", "Paste");
      await until(
        "text pasted over the selection",
        async () =>
          (await window.evaluate(`document.querySelector('#text-menu-fixture textarea').value`)) ===
          "keep from clipboard end",
        5_000,
      );

      await window.evaluate(`(() => {
      const node = document.querySelector('#text-menu-fixture p').firstChild;
      window.getSelection().setBaseAndExtent(node, 7, node, 21);
    })()`);
      await choose("p", "Copy");
      await until(
        "selected text copied",
        async () => (await window.evaluate(`navigator.clipboard.readText()`, true)) === "selected words",
        5_000,
      );
    } finally {
      await window.evaluate(`document.querySelector('#text-menu-fixture')?.remove()`);
    }
  },
  30_000,
);

// spec: UI-791
test("downloads land in Downloads, numbered rather than replaced", async () => {
  const page = await guest();
  await page.evaluate(`document.getElementById("download").click()`, true);
  await page.evaluate(`document.getElementById("download").click()`, true);
  const downloads = join(home.path, "Downloads");
  const files = await until("two downloads", () => {
    const names = existsSync(downloads) ? readdirSync(downloads).filter((name) => !name.endsWith(".crdownload")) : [];
    return names.length >= 2 ? names.sort() : undefined;
  });
  expect(files).toEqual(["notes (1).txt", "notes.txt"]);
  page.close();
}, 60_000);

// spec: UI-1100
test("ui.desktop changes the web pages' permissions and the downloads folder at once", async () => {
  const page = await guest();
  const geolocation = `navigator.permissions.query({ name: "geolocation" }).then((status) => status.state)`;
  expect(await page.evaluate(geolocation)).toBe("denied");
  const protocol = await Connection.open({ url: daemon.url, token: daemon.token }, "omfp/desktop-test");
  try {
    await protocol.call("settings.set", { ui: { desktop: { webPermissions: ["geolocation"], downloads: "~/Inbox" } } });
    // The window applies a settings change whole: once the permission shows, so does the folder.
    await until("geolocation granted", async () => (await page.evaluate(geolocation)) === "granted");
    await page.evaluate(`document.getElementById("download").click()`, true);
    const inbox = join(home.path, "Inbox");
    await until("a download in ~/Inbox", () => existsSync(join(inbox, "notes.txt")));
  } finally {
    try {
      await protocol.call("settings.set", { ui: { desktop: { webPermissions: null, downloads: null } } });
      await until("default permissions restored", async () => (await page.evaluate(geolocation)) === "denied");
    } finally {
      page.close();
      protocol.close();
    }
  }
}, 60_000);

// spec: UI-1708
test("guest media requests open omfp's modal, remember Allow, and obey an explicit webPermissions list", async () => {
  const page = await guest();
  const protocol = await Connection.open({ url: daemon.url, token: daemon.token }, "omfp/desktop-test");
  const origin = `http://127.0.0.1:${pages.port}`;
  const geolocation = `navigator.permissions.query({ name: "geolocation" }).then((status) => status.state)`;
  const startCapture = (kind: "audio" | "video") =>
    page.evaluate(
      `{
      window.__mediaResult = undefined;
      void navigator.mediaDevices.getUserMedia({ ${kind}: true }).then((stream) => {
        const tracks = stream.getTracks();
        tracks.forEach((track) => track.stop());
        window.__mediaResult = tracks.map((track) => track.kind).join(",");
      }, (error) => { window.__mediaResult = error.name; });
    }`,
      true,
    );
  const captureResult = () =>
    until("the guest's media request to finish", () => page.evaluate<string>("window.__mediaResult"));
  const capture = async (kind: "audio" | "video") => {
    await startCapture(kind);
    return captureResult();
  };
  const modal = `document.querySelector('[data-testid="guest-media-dialog"]')`;
  const open = (device: string) =>
    until(`the ${device} permission modal`, () =>
      window.evaluate<boolean>(`${modal}?.textContent?.includes(${JSON.stringify(device)}) === true`),
    );
  const closed = () => until("the media permission modal to close", () => window.evaluate<boolean>(`!${modal}`));
  const click = async (label: string) => {
    const at = await until(`clickable ${label}`, () =>
      window.evaluate<{ x: number; y: number } | false>(`(() => {
      const target = [...(${modal}?.querySelectorAll('button,label') ?? [])].find(
        (element) => element.textContent.trim() === ${JSON.stringify(label)});
      if (!target || target.disabled) return false;
      const box = target.getBoundingClientRect();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      return target.contains(document.elementFromPoint(x, y)) && { x, y };
    })()`),
    );
    for (const type of ["mousePressed", "mouseReleased"]) {
      await window.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
    }
  };
  const remembered = () =>
    JSON.parse(readFileSync(join(home.path, "desktop", "electron", "site-media-permissions.json"), "utf8"));
  let explicit = false;
  try {
    expect(await page.evaluate("location.origin")).toBe(origin);
    expect(await page.evaluate("typeof window.omfpGuestMedia")).toBe("undefined");
    await enterVideoFullscreen(page);
    await startCapture("video");
    await open("camera");
    expect(await window.evaluate("document.fullscreenElement")).toBeNull();
    expect(await window.evaluate<string>(`${modal}.textContent`)).toContain(origin);
    expect(await window.evaluate<boolean>(`${modal}.querySelector('input[type="checkbox"]').checked`)).toBe(false);
    // Just after the fullscreen exit, on a busy machine, Chromium can still route a click to the guest under the modal,
    // although the page already hit-tests the button there: click again until the modal takes it.
    await until("Block to take the click", async () => {
      if (await window.evaluate<boolean>(`!${modal}`)) return true;
      await click("Block");
      return until("the modal to close", () => window.evaluate<boolean>(`!${modal}`), 1000);
    });
    expect(await captureResult()).toBe("NotAllowedError");
    await closed();
    await startCapture("video");
    await open("camera");
    await click("Allow");
    expect(await captureResult()).toBe("video");
    await closed();
    expect(await page.evaluate(`navigator.permissions.query({ name: "camera" }).then((status) => status.state)`)).toBe(
      "denied",
    );
    await startCapture("video");
    await open("camera");
    await click("Remember for this site");
    await click("Allow");
    expect(await captureResult()).toBe("video");
    await closed();
    expect(await capture("video")).toBe("video");
    expect(await window.evaluate<boolean>(`!${modal}`)).toBe(true);
    expect(remembered()).toEqual({ [origin]: { camera: true } });

    // The camera grant cannot answer a microphone request.
    await startCapture("audio");
    await open("microphone");
    expect(await window.evaluate<string>(`${modal}.textContent`)).toContain(origin);
    // Exercise the trusted navigation callback without tearing down the document holding the pending request.
    await inspectMain(`(() => {
      const guest = require("electron").webContents.getAllWebContents().find((contents) => contents.getType() === "webview");
      guest.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    })()`);
    expect(await captureResult()).toBe("NotAllowedError");
    await closed();
    expect(remembered()).toEqual({ [origin]: { camera: true } });

    await startCapture("audio");
    await open("microphone");
    explicit = true;
    await protocol.call("settings.set", { ui: { desktop: { webPermissions: ["geolocation"] } } });
    await until("the explicit guest permissions", async () => (await page.evaluate(geolocation)) === "granted");
    expect(await captureResult()).toBe("NotAllowedError");
    await closed();
    expect(await capture("video")).toBe("NotAllowedError");
    expect(await window.evaluate<boolean>(`!${modal}`)).toBe(true);
  } finally {
    try {
      if (explicit) {
        await protocol.call("settings.set", { ui: { desktop: { webPermissions: null } } });
        await until("the default guest permissions", async () => (await page.evaluate(geolocation)) === "denied");
      }
    } finally {
      page.close();
      protocol.close();
    }
  }
}, 120_000);

test("agents drive the widget's page through the daemon's relay", async () => {
  const relay = await until("the relay", () =>
    BrowserCdp.connect(daemon.cdpUrl).then(
      (connection) => connection,
      () => undefined,
    ),
  );
  const browser = new Browser(relay);
  await browser.adopt("test");
  const tab = browser.tabs().find((info) => info.url.includes(`127.0.0.1:${pages.port}`));
  expect(tab).toBeDefined();
  const handle = browser.tab(tab?.id);
  await browser.click(handle, { selector: "#button" }, "click");
  expect(await browser.evaluate(handle, `document.getElementById("out").textContent`, "evaluate")).toContain("clicked");
  // It opens no page of its own.
  await expect(browser.open("https://example.com/", "open")).rejects.toThrow("opens and closes no page");
  await browser.closeAll();
  relay.close();
}, 60_000);

// spec: DMN-1236
test("a daemon's relay shows only the pages of the windows on that daemon", async () => {
  const other = await startDaemon({
    dataDir: join(home.path, "other"),
    home: join(home.path, "other-workspaces"),
    configDir: join(home.path, "other-config"),
    webDir: WEB,
  });
  const base = other.url.replace(/^ws:/, "http:").replace(/api\/ws$/, "");
  // A window on the other daemon, handed to the shell of the file's tests (one process per data directory).
  const launcher = Bun.spawn(
    shellCommand(["desktop", "--connect", base, "--token", other.token, "--data-dir", join(home.path, "desktop")]),
    { env: isolated(home.path), stdout: "ignore", stderr: "ignore" },
  );
  try {
    type Targets = { targetInfos: { targetId: string; url: string }[] };
    // A relay answering: its client is closed at once while no desktop window serves it yet.
    const answering = (url: string) =>
      until("a relay serving", async () => {
        const connection = await BrowserCdp.connect(url);
        try {
          return { connection, targets: await connection.send<Targets>("Target.getTargets") };
        } catch {
          connection.close();
          return undefined;
        }
      });
    const { connection: relay, targets } = await answering(other.cdpUrl);
    expect(targets.targetInfos).toEqual([]);
    // Nor can it attach to the widget page of the first daemon's window.
    const { connection: mine, targets: theirs } = await answering(daemon.cdpUrl);
    const widget = theirs.targetInfos.find((info) => info.url.includes(`127.0.0.1:${pages.port}`));
    expect(widget).toBeDefined();
    await expect(relay.send("Target.attachToTarget", { targetId: widget?.targetId, flatten: true })).rejects.toThrow(
      "no widget page",
    );
    mine.close();
    relay.close();
  } finally {
    launcher.kill("SIGTERM");
    await launcher.exited;
    await other.stop();
  }
}, 60_000);

// spec: UI-698
test("a popup closes with the window's document: a reload leaves none over the new page", async () => {
  const page = await guest();
  const mark = (await log()).length;
  await userClick(page, "#popup");
  await logged("popup-navigate", ends("url", "/two"), mark);
  page.close();
  const popupPage = async () =>
    (await targets()).some((target) => target.type === "page" && target.url.endsWith("/two"));
  expect(await popupPage()).toBe(true);
  await window.send("Page.reload");
  await until("no popup page", async () => !(await popupPage()));
}, 60_000);

async function switchTo(protocol: Connection, view: string): Promise<void> {
  await until(`the desktop window to accept view.switch ${view}`, async () => {
    const { windows } = (await protocol.call("windows.list", {})) as {
      windows: { windowId: number; desktop: unknown }[];
    };
    const id = windows.find((entry) => entry.desktop != null)?.windowId;
    return id === undefined
      ? undefined
      : protocol.call("windows.run", { windowId: id, command: "view.switch", args: [view] });
  });
  await until(`the ${view} view to show`, () =>
    window.evaluate<boolean>(`!!document.querySelector('[data-testid="view"][data-view="${view}"]')`),
  );
}

async function videoGuest() {
  const target = await until("the video guest", async () =>
    (await targets()).find((target) => target.type === "webview" && target.url === `http://127.0.0.1:${pages.port}/`),
  );
  const page = await cdp(target.webSocketDebuggerUrl);
  try {
    await until("the video fixture to load", () => page.evaluate<boolean>("!!window.fullscreenChanges"));
    return { target, page };
  } catch (error) {
    page.close();
    throw error;
  }
}

// spec: UI-1614
test.each([false, true])(
  "switching views exits guest fullscreen without destroying it (window fullscreen: %s)",
  async (preexisting) => {
    const protocol = await Connection.open({ url: daemon.url, token: daemon.token }, "omfp/desktop-test");
    let guestPage: Cdp | undefined;
    try {
      // A host reload (including the popup test above) need not select the WebView's view again.
      await switchTo(protocol, "web");
      const { target, page } = await videoGuest();
      guestPage = page;
      expect(await nativeFullscreenIs(false)).toBe(true);
      if (preexisting) {
        await nativeWindow("win.setFullScreen(true)");
        await until("independent window fullscreen", () => nativeFullscreenIs(true));
      }
      await enterVideoFullscreen(page);
      await until("the embedder to show the fullscreen guest", () =>
        window.evaluate<boolean>("!!document.fullscreenElement"),
      );
      // The request can resolve before Chromium delivers fullscreenchange, especially when the window was
      // already fullscreen. Let the listener observe the video before hiding the document that owns it.
      await until("the guest to report fullscreen entry", () =>
        page.evaluate<boolean>("window.fullscreenChanges.length > 0"),
      );
      expect(await page.evaluate("window.fullscreenChanges")).toEqual(["video"]);
      await switchTo(protocol, "default");
      expect(
        await window.evaluate(`!!document.querySelector('[data-testid="kept-view"][data-view="web"] webview')`),
      ).toBe(true);
      expect((await targets()).some((entry) => entry.id === target.id)).toBe(true);
      await until(
        "the hidden guest to leave fullscreen",
        () => page.evaluate<boolean>("document.fullscreenElement === null"),
        5000,
      );
      await until("the native window to return to its original mode", () => nativeFullscreenIs(preexisting), 5000);
      await until("the embedder to leave element fullscreen", () =>
        window.evaluate<boolean>("document.fullscreenElement === null"),
      );
      expect((await targets()).some((entry) => entry.id === target.id)).toBe(true);
      await switchTo(protocol, "web");
      // Chromium can defer the event's rendering step while the guest is hidden. The DOM state above must
      // already be clear while hidden; check the same document's event history once it is shown again.
      const changes = await until(
        "the guest to report fullscreen exit",
        async () => {
          const events = await page.evaluate<(string | null)[]>("window.fullscreenChanges");
          return events?.includes(null) && events;
        },
        5_000,
      );
      expect(changes).toEqual(["video", null]);
      // This value came from the click handler in the same document, not a new load of the fixture.
      expect(await page.evaluate("window.fullscreenResult")).toBe("entered");
      expect(await page.evaluate("document.fullscreenElement === null")).toBe(true);
    } finally {
      try {
        await window.evaluate(`document.fullscreenElement && document.exitFullscreen()`).catch(() => {});
        await exitNativeFullscreen();
        await switchTo(protocol, "web");
        await guestPage?.evaluate("window.fullscreenChanges = []; window.fullscreenResult = undefined;");
      } finally {
        guestPage?.close();
        protocol.close();
      }
    }
  },
  60_000,
);

// spec: UI-1613
test.each(["replace", "reload", "remove", "remove-in-native-fullscreen"])(
  "guest fullscreen ends when its webview goes away, but independent window fullscreen stays (%s)",
  async (action) => {
    const protocol = await Connection.open({ url: daemon.url, token: daemon.token }, "omfp/desktop-test");
    let guestPage: Cdp | undefined;
    const preexisting = action === "remove-in-native-fullscreen";
    try {
      await switchTo(protocol, "web");
      const { target, page } = await videoGuest();
      guestPage = page;
      expect(await nativeFullscreenIs(false)).toBe(true);
      if (preexisting) {
        await nativeWindow("win.setFullScreen(true)");
        await until("independent window fullscreen", () => nativeFullscreenIs(true));
      }
      await enterVideoFullscreen(page);
      await until("the fullscreen element in the embedder", () =>
        window.evaluate<boolean>("!!document.fullscreenElement"),
      );
      if (action === "reload") await window.send("Page.reload");
      else if (action === "replace") {
        // A change of setup discards the old guest and makes a new one in the same slot (UI-687).
        await window.evaluate(`(() => {
          const slot = document.fullscreenElement.closest("[data-omfp-web-view]");
          slot.dataset.setup = JSON.stringify({ ...JSON.parse(slot.dataset.setup), scripts: [] });
        })()`);
      } else await window.evaluate("document.fullscreenElement.remove()");
      await until(
        "the fullscreen guest to be destroyed",
        async () => !(await targets()).some((entry) => entry.id === target.id),
      );
      await until("the window's original fullscreen state", () => nativeFullscreenIs(preexisting), 5000);
      if (action === "remove") await window.send("Page.reload");
    } finally {
      try {
        await exitNativeFullscreen();
      } finally {
        guestPage?.close();
        protocol.close();
      }
    }
  },
  60_000,
);
