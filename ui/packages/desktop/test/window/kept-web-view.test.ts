/**
 * A page kept under one `instanceKey` for every window (UI-1720..UI-1725): two Electron windows of one shell show the
 * same widget (`fixtures/kept-web-view-widget.tsx`), whose `WebView` has a key; the test drives the windows' pages and
 * the kept page over CDP, and reads where the native view is from the main process's inspector (test-only switches).
 */

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server, Subprocess } from "bun";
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

/** The widget's script: answers the widget's pings, so that the test sees which window gets the page's messages. */
const SCRIPT = `(() => {
  if (!window.omfp) return;
  window.omfp.listen((message) => {
    if (message.type === "ping") window.omfp.post({ type: "pong" });
  });
})();`;

/** A page that never stops drawing, so that a live mirror of it changes, and plays a sound on demand. */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Kept</title></head>
<body style="margin:0"><canvas id="canvas" width="320" height="200"></canvas><input id="field">
<button id="fullscreen">Fullscreen</button><button id="popup">Popup</button>
<video id="video" muted width="160" height="100"></video>
<script>
  window.frames_ = 0;
  const context = document.getElementById("canvas").getContext("2d");
  const draw = () => {
    window.frames_ += 1;
    context.fillStyle = "hsl(" + ((window.frames_ * 7) % 360) + ", 80%, 50%)";
    context.fillRect(0, 0, 320, 200);
    requestAnimationFrame(draw);
  };
  draw();
  // A playing video, its frames from the canvas: moving the page must not pause or restart it.
  const video = document.getElementById("video");
  window.plays = 0;
  video.addEventListener("play", () => { window.plays += 1; });
  video.srcObject = document.getElementById("canvas").captureStream(30);
  video.play();
  window.fullscreenChanges = [];
  document.addEventListener("fullscreenchange", () => window.fullscreenChanges.push(!!document.fullscreenElement));
  document.getElementById("fullscreen").addEventListener("click", () => document.body.requestFullscreen());
  document.getElementById("popup").addEventListener("click", () => {
    window.popped = window.open("/popup", "login", "popup,width=400,height=300");
  });
</script></body></html>`;

let pages: Server<undefined>;
let daemon: Daemon;
let shell: Subprocess;
let second: Subprocess | undefined;
let main: Cdp;
let home: { path: string; dispose(): void };
let devtools: number;
let base: string;
let args: string[];
/** The windows' pages, in the order they opened. */
const windows: Cdp[] = [];

beforeAll(async () => {
  pages = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } }),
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
  await protocol.call("settings.set", { ui: { desktop: { popupWait: 2 } } });
  await protocol.call("views.mount", {
    workspaceId: workspace.id,
    id: "kept",
    view: "web",
    code: readFileSync(join(import.meta.dir, "fixtures", "kept-web-view-widget.tsx"), "utf8"),
    props: { url: `http://127.0.0.1:${pages.port}/`, scripts: [SCRIPT] },
  });
  protocol.close();
  base = daemon.url.replace(/^ws:/, "http:").replace(/api\/ws$/, "");
  const data = join(home.path, "desktop");
  args = ["desktop", "--connect", base, "--token", daemon.token, "--data-dir", data, "--thread", thread.id];
  args.push("--view", "web");
  shell = Bun.spawn(
    shellCommand(
      args,
      ["--remote-debugging-port=0", "--inspect=127.0.0.1:0", "--use-fake-device-for-media-stream"],
      "300s",
    ),
    {
      env: isolated(home.path),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  let inspector: string | undefined;
  void (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of shell.stderr as ReadableStream<Uint8Array>) {
      const text = decoder.decode(chunk, { stream: true });
      if (inspector !== undefined) continue;
      pending += text;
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
  windows.push(await windowPage());
  await until("the kept page", async () => (await log(0)).some((line) => line.kind === "load"), 60_000);
  // A second window of the same view, its own `omfp desktop` handing it to the first shell.
  second = Bun.spawn(shellCommand(args, [], "300s"), { env: isolated(home.path), stdout: "pipe", stderr: "pipe" });
  windows.push(await windowPage());
  await until(
    "the second window's WebView",
    async () => (await log(1)).some((line) => line.kind === "navigate"),
    60_000,
  );
  // Side by side, as a user watching both would have them: a window under another may not paint.
  await inspectMain(`require("electron").BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id)
    .forEach((win, at) => win.setBounds({ x: at * 640, y: 0, width: 640, height: 800 }))`);
  if (process.platform === "darwin") {
    await inspectMain(`require("electron").BrowserWindow.getAllWindows().forEach((win) => {
      win.testSettledFullscreen = win.isFullScreen();
      win.on("enter-full-screen", () => { win.testSettledFullscreen = true; });
      win.on("leave-full-screen", () => { win.testSettledFullscreen = false; });
    })`);
  }
}, 180_000);

// Every test starts alike: both widgets as they started, one page under the key, shown by the first window, out of
// fullscreen (the page itself may be the one an earlier test left: that is what a kept page is).
beforeEach(async () => {
  // (Only those in fullscreen: on a display without a window manager this moves a window that is not.)
  await inspectMain(
    `require("electron").BrowserWindow.getAllWindows().forEach((win) => win.isFullScreen() && win.setFullScreen(false))`,
  );
  for (const index of [0, 1]) await press(index, "reset");
  await until("one kept page", async () => (await where()).pages === 1);
  const page = await keptPage();
  try {
    await until("the page loaded", () =>
      page.evaluate<boolean>("document.readyState === 'complete' && !!window.fullscreenChanges"),
    );
    await page.evaluate(
      `(async () => {
        if (document.fullscreenElement) await Document.prototype.exitFullscreen.call(document);
        window.fullscreenChanges = [];
      })()`,
    );
  } finally {
    page.close();
  }
  await focus(0);
  await until("the page shown by the first window", async () => {
    const now = await where();
    return now.window === 0 && now.visible && now.fullscreen.every((mode) => mode === false);
  });
}, 60_000);

afterAll(async () => {
  main?.close();
  for (const page of windows) page.close();
  second?.kill("SIGTERM");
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

const opened = new Set<string>();

/** The page of the next window that opens. */
async function windowPage(): Promise<Cdp> {
  const target = await until(
    "a window's page",
    async () =>
      (await targets()).find((entry) => entry.type === "page" && entry.url.startsWith(base) && !opened.has(entry.id)),
    60_000,
  );
  opened.add(target.id);
  return cdp(target.webSocketDebuggerUrl);
}

/** The kept pages: every widget page of the test's server. */
async function keptTargets(): Promise<Target[]> {
  return (await targets()).filter((entry) => entry.url.startsWith(`http://127.0.0.1:${pages.port}/`));
}

async function keptPage(): Promise<Cdp> {
  const [target] = await until("the kept page", async () => {
    const found = await keptTargets();
    return found.length > 0 && found;
  });
  if (target === undefined) throw new Error("no kept page");
  return cdp(target.webSocketDebuggerUrl);
}

/** Evaluate in Electron's main process, where the inspector exposes `require`. */
async function inspectMain<T>(expression: string): Promise<T> {
  const { result, exceptionDetails } = await main.send<{ result: { value: T }; exceptionDetails?: unknown }>(
    "Runtime.evaluate",
    { expression, includeCommandLineAPI: true, returnByValue: true, awaitPromise: true },
  );
  if (exceptionDetails) throw new Error(`main process: ${JSON.stringify(exceptionDetails)}`);
  return result.value;
}

/** The native windows in the order they opened, and where the kept page's view is. */
const native = () => `(() => {
  const { BrowserWindow, webContents } = require("electron");
  const all = BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id);
  const kept = webContents.getAllWebContents().filter((c) => c.getURL().startsWith("http://127.0.0.1:${pages.port}/"));
  const views = all.map((win) => win.contentView.children.filter((view) => kept.includes(view.webContents)));
  return { all, kept, views };
})()`;

interface Where {
  /** The window (0-based, in opening order) whose content view has the kept page's view; -1 for none. */
  window: number;
  visible: boolean;
  pages: number;
  muted: boolean;
  bounds: { x: number; y: number; width: number; height: number } | null;
  fullscreen: (boolean | null)[];
}

async function where(): Promise<Where> {
  return inspectMain<Where>(`(() => {
    const { all, kept, views } = ${native()};
    const window = views.findIndex((list) => list.length > 0);
    const view = window < 0 ? undefined : views[window][0];
    return {
      window,
      visible: view?.getVisible() ?? false,
      pages: kept.length,
      muted: kept[0]?.isAudioMuted() ?? false,
      bounds: view === undefined ? null : view.getBounds(),
      fullscreen: all.map((win) => win.testSettledFullscreen !== undefined &&
        win.testSettledFullscreen !== win.isFullScreen() ? null : win.isFullScreen()),
    };
  })()`);
}

// AppKit can focus the second window when the first leaves its fullscreen space. Leave the mirror
// visible but keep that unrelated focus change out of the fullscreen journeys until the requested move.
let restoreFocusable: boolean | undefined;
async function holdFirstWindow(): Promise<void> {
  if (process.platform === "darwin") {
    restoreFocusable = await inspectMain<boolean>(`(() => {
      const second = ${native()}.all[1];
      const previous = second.isFocusable();
      second.setFocusable(false);
      return previous;
    })()`);
  }
  await focus(0);
  await until("the first window showing the page", async () => {
    const now = await where();
    return now.window === 0 && now.visible;
  });
}

async function releaseSecondWindow(): Promise<void> {
  if (restoreFocusable === undefined) return;
  await inspectMain(`${native()}.all[1].setFocusable(${restoreFocusable})`);
  restoreFocusable = undefined;
}

afterEach(releaseSecondWindow);

/** Gives window `index` the focus, as a click on it would. */
async function focus(index: number): Promise<void> {
  await inspectMain(`(() => {
    const all = require("electron").BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id);
    all[${index}].focus();
    // Without a window manager (Xvfb) X11 does not always move the focus: tell the windows as a click would.
    for (const win of all) if (win !== all[${index}]) win.emit("blur");
    all[${index}].emit("focus");
  })()`);
}

/** Window `index`'s widget log: one `{ kind, value }` per callback. */
async function log(index: number): Promise<{ kind: string; value: unknown }[]> {
  const text = await (windows[index] as Cdp).evaluate<string>(
    `document.querySelector("[data-test-log]")?.textContent ?? ""`,
  );
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { kind: string; value: unknown });
}

const press = (index: number, name: string) =>
  (windows[index] as Cdp).evaluate(`document.querySelector('[data-test="${name}"]').click()`, true);

/** Whether window `index`'s placeholder shows a live mirror of the page whose frames move on. */
async function mirrored(index: number): Promise<boolean> {
  return (windows[index] as Cdp).evaluate<boolean>(`(async () => {
    const video = document.querySelector("[data-omfp-web-view] > video[data-omfp-web-view-mirror][data-live]");
    if (!video || getComputedStyle(video).opacity !== "1") return false;
    // Two new frames presented, or none within the bound: \`until\` asks again.
    return new Promise((done) => {
      const bound = setTimeout(() => done(false), 5000);
      video.requestVideoFrameCallback(() =>
        video.requestVideoFrameCallback(() => {
          clearTimeout(bound);
          done(true);
        }),
      );
    });
  })()`);
}

/** Ctrl+L in `page`, through Chromium's browser keyboard handling (a native virtual key code). */
async function ctrlL(page: Cdp): Promise<void> {
  const fields = {
    key: "l",
    code: "KeyL",
    windowsVirtualKeyCode: 76,
    nativeVirtualKeyCode: LINUX ? 108 : 37,
    modifiers: 2,
  };
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...fields });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...fields });
}

const noMirror = (index: number) =>
  (windows[index] as Cdp).evaluate<boolean>(
    `!document.querySelector("[data-omfp-web-view] > video, [data-omfp-web-view] > img[data-omfp-web-view-capture]")`,
  );

// spec: UI-1720, UI-1721, UI-1722, UI-1611
test("a second window takes the focused page without reloading it, and the first shows a live mirror", async () => {
  const page = await keptPage();
  try {
    await page.evaluate(`window.mark = "first"; document.getElementById("field").value = "typed"`);
    await until("the video playing", () => page.evaluate<boolean>("!video.paused && video.currentTime > 0"));
    const plays = await page.evaluate<number>("window.plays");
    const played = await page.evaluate<number>("video.currentTime");
    expect((await where()).window).toBe(0);
    await focus(1);
    await until("the view in the second window", async () => {
      const now = await where();
      return now.window === 1 && now.visible;
    });
    // One page, the same document: nothing reloaded it.
    expect((await keptTargets()).length).toBe(1);
    expect(await page.evaluate(`[window.mark, document.getElementById("field").value]`)).toEqual(["first", "typed"]);
    // The video plays on, never paused nor started again.
    await until("the video further on", () => page.evaluate<boolean>(`video.currentTime > ${played} + 0.2`));
    expect(await page.evaluate("[video.paused, window.plays]")).toEqual([false, plays]);
    await until("a live mirror in the first window", () => mirrored(0));
    expect(await noMirror(1)).toBe(true);
    // The second window's shortcuts, which it registered while the first showed the page, are its own now.
    if (
      await inspectMain<boolean>(
        `require("electron").BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id)[1].isFocused()`,
      )
    ) {
      const before = (await log(1)).length;
      await press(1, "focus");
      await until("the page focused", () => page.evaluate<boolean>("document.hasFocus()"));
      await ctrlL(page);
      await until("the shortcut in the second window", async () =>
        (await log(1)).slice(before).some((line) => line.kind === "shortcut" && line.value === "address"),
      );
    }
  } finally {
    page.close();
  }
}, 90_000);

// spec: UI-1721, UI-1723
test("focus brings the page back; its messages reach the window showing it, its navigations every window", async () => {
  const page = await keptPage();
  try {
    await page.evaluate(`window.mark = "first"`);
    await focus(1);
    await until("the view in the second window", async () => (await where()).window === 1);
    await focus(0);
    await until("the view back in the first window", async () => {
      const now = await where();
      return now.window === 0 && now.visible;
    });
    expect(await page.evaluate("window.mark")).toBe("first");
    await until("a live mirror in the second window", () => mirrored(1));
    expect(await noMirror(0)).toBe(true);
    const before = [(await log(0)).length, (await log(1)).length] as const;
    // The second window's widget talks to the page too, but the page's answers go to the first.
    await press(1, "post");
    await press(0, "post");
    await until(
      "both pongs in the first window",
      async () => (await log(0)).slice(before[0]).filter((line) => line.kind === "message").length === 2,
    );
    await page.evaluate(`history.pushState({}, "", "/pushed")`);
    for (const index of [0, 1]) {
      await until(`the navigation in window ${index + 1}`, async () =>
        (await log(index))
          .slice(before[index])
          .some(
            (line) => line.kind === "navigate" && String(Reflect.get(Object(line.value), "url")).endsWith("/pushed"),
          ),
      );
    }
    expect((await log(1)).slice(before[1]).some((line) => line.kind === "message")).toBe(false);
  } finally {
    page.close();
  }
}, 60_000);

// spec: UI-1722
test("omfp's UI over the page shows a live mirror of it, not a still", async () => {
  await focus(0);
  await press(0, "cover");
  try {
    await until("the view hidden under the cover", async () => !(await where()).visible);
    await until("a live mirror under the cover", () => mirrored(0));
  } finally {
    await press(0, "cover");
  }
  await until("the view back", async () => (await where()).visible);
  await until("no mirror once uncovered", () => noMirror(0));
  // A window mirroring the page takes it while covered: its live mirror stays on.
  await focus(1);
  await until("the view in the second window", async () => (await where()).window === 1);
  await until("a live mirror in the first window", () => mirrored(0));
  await press(0, "cover");
  try {
    await focus(0);
    await until("the first window owning the covered page", async () => {
      const now = await where();
      return now.window === 0 && !now.visible;
    });
    await until("its mirror still live", () => mirrored(0));
  } finally {
    await press(0, "cover");
  }
  await until("the view back in the first window", async () => (await where()).visible);
}, 60_000);

// spec: UI-1724
test("a page no WebView has waits muted for one, then closes", async () => {
  const page = await keptPage();
  try {
    await page.evaluate(`window.mark = "kept"`);
  } finally {
    page.close();
  }
  await press(0, "mount");
  await press(1, "mount");
  await until("the page waiting, muted, in no window", async () => {
    const now = await where();
    return now.window === -1 && now.pages === 1 && now.muted;
  });
  // Back within `ui.desktop.popupWait`: the same page, its sound back.
  await press(1, "mount");
  await until("the page back in the second window", async () => (await where()).window === 1);
  expect((await where()).muted).toBe(false);
  const again = await keptPage();
  try {
    expect(await again.evaluate("window.mark")).toBe("kept");
  } finally {
    again.close();
  }
  await press(1, "mount");
  await until("the page closed after the wait", async () => (await where()).pages === 0, 10_000);
  await press(0, "mount");
  await press(1, "mount");
  await until("a new page", async () => (await where()).pages === 1);
  const fresh = await keptPage();
  try {
    await until("the new page loaded", () => fresh.evaluate<boolean>("document.readyState === 'complete'"));
    expect(await fresh.evaluate("window.mark ?? null")).toBe(null);
  } finally {
    fresh.close();
  }
}, 60_000);

// spec: UI-1724
test("a page no WebView has gets no permission until one takes it again", async () => {
  const query = async () => {
    const page = await keptPage();
    try {
      return await page.evaluate<string>(
        `navigator.permissions.query({ name: "clipboard-write" }).then((status) => status.state)`,
      );
    } finally {
      page.close();
    }
  };
  expect(await query()).toBe("granted");
  await press(0, "mount");
  await press(1, "mount");
  await until("the page waiting in no window", async () => (await where()).window === -1);
  expect(await query()).not.toBe("granted");
  await press(0, "mount");
  await until("the page back", async () => (await where()).window === 0);
  expect(await query()).toBe("granted");
}, 60_000);

// spec: UI-1724
test("a page granted the camera closes at once when no WebView has it", async () => {
  const protocol = await Connection.open({ url: daemon.url, token: daemon.token }, "omfp/desktop-test");
  try {
    await protocol.call("settings.set", {
      ui: { desktop: { popupWait: 30, webPermissions: ["camera", "clipboard-sanitized-write"] } },
    });
    const page = await keptPage();
    try {
      await until("the camera given", () =>
        page.evaluate<boolean>(
          `navigator.mediaDevices.getUserMedia({ video: true }).then((stream) => { window.camera = stream; return true; }, () => false)`,
        ),
      );
    } finally {
      page.close();
    }
    const parked = Date.now();
    await press(0, "mount");
    await press(1, "mount");
    await until("the page closed", async () => (await where()).pages === 0, 10_000);
    // Well before `ui.desktop.popupWait` (30 s): at once.
    expect(Date.now() - parked).toBeLessThan(10_000);
  } finally {
    await protocol.call("settings.set", { ui: { desktop: { popupWait: 2, webPermissions: null } } });
    protocol.close();
  }
}, 60_000);

// spec: UI-1725
test("a fullscreen entry arriving under a cover exits and the next uncovered entry works", async () => {
  await holdFirstWindow();
  const page = await keptPage();
  try {
    await press(0, "cover");
    try {
      await until("the view hidden under the cover", async () => !(await where()).visible);
      // Chromium can leave in the capture handler before the document observes its own entry.
      // Await the successful request and both changes, not a transient element in a hidden page.
      expect(await page.evaluate<boolean>("document.body.requestFullscreen().then(() => true)", true)).toBe(true);
      await until("the late entry undone while still covered", () =>
        page.evaluate<boolean>("window.fullscreenChanges.length === 2 && !document.fullscreenElement"),
      );
      await until("the window back to its previous mode", async () => (await where()).fullscreen[0] === false);
    } finally {
      await press(0, "cover");
    }
    await until("the view shown again", async () => (await where()).visible);
    await page.evaluate("document.body.requestFullscreen().then(() => true)", true);
    await until("the new fullscreen accepted", async () => {
      const now = await where();
      return (
        now.fullscreen[0] === true &&
        page.evaluate<boolean>("window.fullscreenChanges.length === 3 && !!document.fullscreenElement")
      );
    });
    await page.evaluate("Document.prototype.exitFullscreen.call(document)");
    await until("the new fullscreen left", () =>
      page.evaluate<boolean>("window.fullscreenChanges.length === 4 && !document.fullscreenElement"),
    );
    await until("the first window out of fullscreen", async () => (await where()).fullscreen[0] === false);
  } finally {
    page.close();
  }
}, 60_000);

// spec: UI-1725
test("a kept page's fullscreen fills its window, and leaves it when the page moves to another window", async () => {
  await holdFirstWindow();
  const page = await keptPage();
  try {
    await until("the page loaded", () => page.evaluate<boolean>("!!window.fullscreenChanges"));
    await page.evaluate(`document.getElementById("fullscreen").click()`, true);
    await until("the page fullscreen", () => page.evaluate<boolean>("!!document.fullscreenElement"));
    await until("the view filling its fullscreen window", async () => {
      const now = await where();
      const size = await inspectMain<number[]>(
        `require("electron").BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id)[0].getContentSize()`,
      );
      return now.fullscreen[0] === true && now.bounds?.width === size[0] && now.bounds?.height === size[1];
    });
    // Hidden without unmounting: it leaves fullscreen, the window its mode.
    await press(0, "hide");
    await until("the hidden page out of fullscreen", () => page.evaluate<boolean>("!document.fullscreenElement"));
    await until("the window back to its mode", async () => {
      const now = await where();
      return now.fullscreen[0] === false && !now.visible;
    });
    await press(0, "hide");
    await until("the view shown again", async () => (await where()).visible);
    await until("the page reported both changes", () =>
      page.evaluate<boolean>("JSON.stringify(window.fullscreenChanges) === '[true,false]'"),
    );
    // omfp's own UI over it ends its fullscreen too.
    await page.evaluate(`document.getElementById("fullscreen").click()`, true);
    await until("the page fullscreen again", () => page.evaluate<boolean>("!!document.fullscreenElement"));
    await until("the window fullscreen again", async () => (await where()).fullscreen[0] === true);
    await press(0, "cover");
    try {
      await until("the covered page out of fullscreen", () => page.evaluate<boolean>("!document.fullscreenElement"));
      // The view stays visible while its mirror starts. Wait for the cover to take effect so the next
      // fullscreen request is made after the cover is removed, with only the dialog to end it.
      await until("the view hidden under the cover", async () => !(await where()).visible);
    } finally {
      await press(0, "cover");
    }
    await until("the view shown again", async () => (await where()).visible);
    // So does a dialog of omfp's anywhere in the window, outside the page's own slot.
    await until("the window out of fullscreen after the cover", async () => (await where()).fullscreen[0] === false);
    await page.evaluate(`document.getElementById("fullscreen").click()`, true);
    await until("the page fullscreen for a dialog", () => page.evaluate<boolean>("!!document.fullscreenElement"));
    await until("the window fullscreen for a dialog", async () => (await where()).fullscreen[0] === true);
    await press(0, "dialog");
    try {
      await until("the page out of fullscreen for the dialog", () =>
        page.evaluate<boolean>("!document.fullscreenElement"),
      );
    } finally {
      await press(0, "dialog");
    }
    await until("the view shown after the dialog", async () => (await where()).visible);
    await until("the window out of fullscreen after the dialog", async () => (await where()).fullscreen[0] === false);
    await page.evaluate(`document.getElementById("fullscreen").click()`, true);
    await until("the page fullscreen once more", () => page.evaluate<boolean>("!!document.fullscreenElement"));
    await until("the window fullscreen once more", async () => (await where()).fullscreen[0] === true);
    // The page's own world cannot keep it in fullscreen: omfp ends it from the isolated preload.
    await page.evaluate("document.exitFullscreen = () => new Promise(() => {})");
    await releaseSecondWindow();
    await focus(1);
    await until("the view in the second window", async () => (await where()).window === 1);
    await until("the page out of fullscreen", () => page.evaluate<boolean>("!document.fullscreenElement"));
    await until("the first window back to its mode", async () => (await where()).fullscreen[0] === false);
    // The same document saw both changes: moving it did not reload it.
    await until("the page to report leaving fullscreen", () =>
      page.evaluate<boolean>(
        "JSON.stringify(window.fullscreenChanges) === '[true,false,true,false,true,false,true,false]'",
      ),
    );
  } finally {
    page.close();
  }
}, 60_000);

// spec: UI-1725
test("a kept page leaving fullscreen by itself gives its window back, and enters it again", async () => {
  await holdFirstWindow();
  const page = await keptPage();
  try {
    for (const round of [1, 2]) {
      await page.evaluate(`document.getElementById("fullscreen").click()`, true);
      await until(`the page fullscreen (${round})`, () => page.evaluate<boolean>("!!document.fullscreenElement"));
      await until(`its window fullscreen (${round})`, async () => (await where()).fullscreen[0] === true);
      // (A test before replaced the document's own `exitFullscreen` in this same page.)
      await page.evaluate("void Document.prototype.exitFullscreen.call(document)");
      await until(`its window back (${round})`, async () => {
        const now = await where();
        return now.fullscreen[0] === false && now.bounds?.y !== 0;
      });
      // The page back at its slot's size, no longer its window's: its exit has gone all the way through.
      await until(`the page at its slot's size (${round})`, async () => {
        const now = await where();
        const [, content = 0] = await inspectMain<number[]>(
          `require("electron").BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id)[0].getContentSize()`,
        );
        const height = await page.evaluate<number>("document.fullscreenElement ? -1 : innerHeight");
        return height > 0 && now.bounds !== null && Math.abs(height - now.bounds.height) < 2 && height < content;
      });
    }
  } finally {
    page.close();
  }
  await releaseSecondWindow();
  await focus(1);
  await until("the view in the second window", async () => (await where()).window === 1);
}, 60_000);

// spec: UI-1720, UI-1721
test("a popup kept under a key of its own moves between windows with its opener", async () => {
  await focus(0);
  await until("the opener in the first window", async () => (await where()).window === 0);
  const opener = await keptPage();
  try {
    await userClick(opener, "#popup");
    const popupTarget = await until("the popup page", async () =>
      (await targets()).find((entry) => entry.url.endsWith("/popup")),
    );
    for (const index of [0, 1]) {
      await until(`the popup's WebView in window ${index + 1}`, () =>
        (windows[index] as Cdp).evaluate<boolean>(`!!document.querySelector('[data-instance-key^="popup:"]')`),
      );
    }
    const popupWindow = () =>
      inspectMain<number>(`(() => {
        const { BrowserWindow, webContents } = require("electron");
        const page = webContents.getAllWebContents().find((c) => c.getURL().endsWith("/popup"));
        return BrowserWindow.getAllWindows()
          .sort((a, b) => a.id - b.id)
          .findIndex((win) => win.contentView.children.some((view) => view.webContents === page));
      })()`);
    await until("the popup shown in the first window", async () => (await popupWindow()) === 0);
    await focus(1);
    await until("the popup in the second window", async () => (await popupWindow()) === 1);
    const popup = await cdp(popupTarget.webSocketDebuggerUrl);
    try {
      expect(await popup.evaluate("window.opener !== null")).toBe(true);
      expect(await opener.evaluate("window.popped.closed")).toBe(false);
      expect((await targets()).filter((entry) => entry.url.endsWith("/popup")).length).toBe(1);
      await opener.evaluate("window.popped.close()");
    } finally {
      popup.close();
    }
    for (const index of [0, 1]) {
      await until(`no popup WebView in window ${index + 1}`, () =>
        (windows[index] as Cdp).evaluate<boolean>(`!document.querySelector('[data-instance-key^="popup:"]')`),
      );
    }
  } finally {
    opener.close();
  }
}, 60_000);

// spec: UI-1724
test("the handle's close closes the page for every window, even right as a WebView takes its key", async () => {
  const before = [(await log(0)).length, (await log(1)).length] as const;
  // From the ref callback of a WebView that just took the key, before the window took it in, which goes right after.
  await press(0, "close-at-once");
  await until("no kept page", async () => (await where()).pages === 0);
  for (const index of [0, 1]) {
    await until(`onClose in window ${index + 1}`, async () =>
      (await log(index)).slice(before[index]).some((line) => line.kind === "close"),
    );
  }
}, 60_000);

// spec: UI-1724
test("a page closed and its key taken again at once gives the new WebView a page of its own, which stays", async () => {
  const old = (await keptTargets())[0]?.id;
  // Closed, and the widget's WebView mounted anew with the key, in the same click.
  await (windows[0] as Cdp).evaluate(
    `document.querySelector('[data-test="close"]').click(); document.querySelector('[data-test="reset"]').click()`,
    true,
  );
  await until("a new page under the key", async () => {
    const found = await keptTargets();
    return found.length === 1 && found[0]?.id !== old;
  });
  await until("the new page shown by the first window", async () => (await where()).window === 0);
  const page = await keptPage();
  try {
    await until("the new page loaded", () => page.evaluate<boolean>("document.readyState === 'complete'"));
  } finally {
    page.close();
  }
  expect((await where()).pages).toBe(1);
}, 60_000);

// spec: UI-1722
test("a page mirrored by another window gets no screen capture of its own", async () => {
  await focus(1);
  await until("a live mirror in the first window", () => mirrored(0));
  const page = await keptPage();
  try {
    await until("the page loaded", () => page.evaluate<boolean>("document.readyState === 'complete'"));
    const answer = await page.evaluate<string>(
      `navigator.mediaDevices.getDisplayMedia({ video: true }).then(() => "granted", (error) => error.name)`,
      true,
    );
    expect(answer).not.toBe("granted");
    // Nor a legacy screen source, even while a mirror of it starts: the page asks again and again as the window that
    // shows it is covered and mirrors it.
    await page.evaluate(`window.screenAnswers = [];
      window.askScreen = setInterval(() => navigator.mediaDevices
        .getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: "screen" } } })
        .then((stream) => { stream.getTracks().forEach((track) => track.stop()); window.screenAnswers.push("granted"); },
          (error) => window.screenAnswers.push(error.name)), 20)`);
    await press(1, "cover");
    try {
      await until("a live mirror under the cover", () => mirrored(1));
    } finally {
      await press(1, "cover");
    }
    await until("the page asked many times", () => page.evaluate<boolean>("window.screenAnswers.length > 10"));
    await page.evaluate("clearInterval(window.askScreen)");
    expect(await page.evaluate<string[]>("window.screenAnswers.filter((answer) => answer === 'granted')")).toEqual([]);
  } finally {
    page.close();
  }
}, 60_000);
