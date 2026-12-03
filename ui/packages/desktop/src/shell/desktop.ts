/**
 * `omfp desktop` (M7): Electron windows on the local TypeScript daemon of the data directory, found on its address or
 * started in the background under the tray (ARC-003, D-16, DMN-128), or with `--connect` on another daemon. A window
 * loads the daemon's own UI over http: no bundled assets, no IPC but the web views' bridge (`web-views.ts`). Every
 * window of a data directory runs in one process, the first `omfp desktop`'s, sharing one web storage
 * (`<data>/electron`); a later `omfp desktop` hands its window over and waits for it to close (UI-225,
 * `instance.ts`).
 */

import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  app,
  BrowserWindow,
  Menu,
  type MenuItemConstructorOptions,
  nativeTheme,
  type Session,
  session,
  shell,
  systemPreferences,
} from "electron";
import {
  defaultConfigDir,
  findOrStart,
  formatAddress,
  type LocalDaemon,
  logFile,
  note,
  plan,
  readToken,
  startChild,
  themeFile,
  tokenFile,
} from "../daemon.ts";
import { followColorScheme } from "../portal.ts";
import { setTheme, websocketUrl } from "../remote.ts";
import { serveRelay } from "./cdp.ts";
import { type Client, claim, PROTOCOL, type Request, type SmokeWait, type WindowSpec } from "./instance.ts";
import { parseDesktopArgs } from "./options.ts";
import {
  browserLine,
  connectBase,
  grants,
  type Launch,
  linkedThread,
  navigation,
  numberedPath,
  savesDownload,
  startFailurePage,
  windowUrl,
  type Zoom,
} from "./policy.ts";
import { selfCommand } from "./self.ts";
import { GUEST_PARTITION, Host, installWebViews, originOf, zoomWindow } from "./web-views.ts";

/** How long a smoke window waits for the shell (TST-033). */
const SMOKE_DEADLINE_MS = process.platform === "darwin" ? 180_000 : 60_000;
/** How often a window opened with `--connect` pushes this machine's theme file (UI-091). */
const THEME_POLL_MS = 1_000;
/** The lines of the daemon's log the start-failure page shows (UI-1004). */
const FAILURE_LOG_LINES = 20;
/** The permissions of the widgets' web pages: the clipboard's sanitized writes (a page's copy button). */
const GUEST_PERMISSIONS: readonly string[] = ["clipboard-sanitized-write"];

/**
 * The page state a smoke check polls, a function of `wait` (a CSS selector or `null`): the shell is connected and shows
 * its main area, whether `wait` matches, the colour scheme the page sees.
 */
const PROBE = `((wait) => {
  const q = (s) => document.querySelector(s);
  return {
    ready: !!q("[data-testid=view], [data-testid=welcome]") && !q("[data-testid=connection-banner]"),
    waited: wait === null || !!q(wait),
    scheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    href: location.href,
    rtcPeerConnection: typeof RTCPeerConnection,
    notification: typeof Notification === "function" ? Notification.permission : "undefined",
    mediaDevices: typeof navigator.mediaDevices,
    webViews: typeof window.__omfpWebViews,
    smoke: document.body.dataset.smoke ?? null,
  };
})`;

/** Who waits for a window (UI-225). */
type Owner = { kind: "process"; code: { value: number } } | { kind: "client"; client: Client } | { kind: "nobody" };

/** An open window. */
interface Shown {
  owner: Owner;
  daemon: WindowSpec["daemon"];
  code: number;
}

/** The windows of this process. */
class Windows {
  readonly #shown = new Map<BrowserWindow, Shown>();
  /** The DevTools relays, one per daemon. */
  readonly #relays = new Map<string, () => void>();

  /** Opens a window on `spec` for `owner` (on the main thread, once the app is ready). */
  open(spec: WindowSpec, smoke: SmokeWait | undefined, owner: Owner): BrowserWindow {
    const url = new URL(spec.url);
    const origin = url.protocol === "data:" ? "null" : url.origin;
    const window = new BrowserWindow({
      width: 1280,
      height: 800,
      title: "omfp",
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#1e1f27" : "#ffffff",
      ...(process.platform === "linux" ? { icon: iconPath() } : {}),
      webPreferences: {
        preload: new URL("./window-preload.cjs", import.meta.url).pathname,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: true,
        spellcheck: false,
      },
    });
    const accent = process.platform === "darwin" ? `#${systemPreferences.getAccentColor().slice(0, 6)}` : undefined;
    new Host(window, origin, accent);
    const contents = window.webContents;
    // DMN-182: the page never leaves the daemon's origin; other web pages and mail links go to the system.
    let home = spec.url;
    const leave = (event: { preventDefault(): void; url: string; isMainFrame: boolean }) => {
      if (!event.isMainFrame) {
        if (navigation(event.url, origin) === "deny") event.preventDefault();
        return;
      }
      const sort = navigation(event.url, origin);
      if (sort === "allow") {
        if (event.url.startsWith(origin)) home = event.url;
        return;
      }
      event.preventDefault();
      if (sort === "external") shell.openExternal(event.url).catch(() => {});
    };
    contents.on("will-frame-navigate", leave);
    contents.on("will-redirect", leave);
    contents.setWindowOpenHandler(({ url: target }) => {
      const thread = linkedThread(target, origin);
      if (thread !== undefined) setImmediate(() => this.openBeside(window, { thread }));
      else if (navigation(target, origin) === "external") shell.openExternal(target).catch(() => {});
      return { action: "deny" };
    });
    // UI-697: the keys go to the page from the start.
    contents.on("did-finish-load", () => contents.focus());
    contents.on("render-process-gone", () => window.loadURL(home).catch(() => {}));
    const shown: Shown = { owner, daemon: spec.daemon, code: 0 };
    this.#shown.set(window, shown);
    window.on("closed", () => {
      this.#shown.delete(window);
      this.#closed(shown);
      this.#stopRelays();
    });
    if (owner.kind === "client") {
      owner.client.send({ kind: "opened", pid: process.pid });
      owner.client.onGone(() => {
        if (!window.isDestroyed()) window.close();
      });
    }
    window.loadURL(spec.url).catch((error: unknown) => note(`omfp desktop: cannot load ${spec.url}: ${String(error)}`));
    if (spec.daemon?.token !== undefined && !this.#relays.has(spec.daemon.base)) {
      this.#relays.set(spec.daemon.base, serveRelay(spec.daemon.base, spec.daemon.token));
    }
    if (smoke !== undefined)
      smokeCheck(
        window,
        smoke,
        (state) => this.#ready(shown, state),
        () => {
          shown.code = 1;
        },
      );
    return window;
  }

  /** One more window on the daemon of `window`, on what `launch` names (UI-047, UI-282). */
  openBeside(window: BrowserWindow | undefined, launch: Launch): void {
    const daemon = (window === undefined ? undefined : this.#shown.get(window)) ?? [...this.#shown.values()][0];
    if (daemon?.daemon === undefined) {
      note("omfp desktop: no new window beside a window on no daemon");
      return;
    }
    const { base, token, local } = daemon.daemon;
    this.open({ url: windowUrl(base, token, local, launch), daemon: daemon.daemon }, undefined, { kind: "nobody" });
  }

  /** A launch asked for a window (UI-225). */
  request(request: Request, client: Client): void {
    if (request.version !== app.getVersion()) {
      note(`omfp desktop: a window of omfp ${request.version} opens in this omfp ${app.getVersion()} process`);
    }
    try {
      this.open(request.window, request.smoke, { kind: "client", client });
    } catch (error) {
      client.send({ kind: "refused", reason: `no window: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  #ready(shown: Shown, state: string): void {
    if (shown.owner.kind === "process") process.stdout.write(`OMFP_SMOKE_READY ${state}\n`);
    else if (shown.owner.kind === "client") shown.owner.client.send({ kind: "ready", state });
  }

  #closed(shown: Shown): void {
    if (shown.owner.kind === "process") shown.owner.code.value = shown.code;
    else if (shown.owner.kind === "client") shown.owner.client.send({ kind: "closed", code: shown.code });
  }

  #stopRelays(): void {
    const bases = new Set([...this.#shown.values()].map((shown) => shown.daemon?.base));
    for (const [base, stop] of this.#relays) {
      if (bases.has(base)) continue;
      stop();
      this.#relays.delete(base);
    }
  }

  /** The window with the keyboard focus, else any. */
  focused(): BrowserWindow | undefined {
    return BrowserWindow.getFocusedWindow() ?? [...this.#shown.keys()][0];
  }
}

/** The 512 px icon (UI-222): the window's on Linux. */
function iconPath(): string {
  return new URL("../../icons/icon.png", import.meta.url).pathname;
}

/**
 * Polls {@link PROBE} every 100 ms; once the shell is ready (in `scheme` and with `wait` matching, when given) says the
 * state (with `pageFocus`, UI-697) and closes the window like the user would, else fails it after the deadline.
 */
function smokeCheck(window: BrowserWindow, smoke: SmokeWait, ready: (state: string) => void, fail: () => void): void {
  const probe = `${PROBE}(${JSON.stringify(smoke.wait ?? null)})`;
  const deadline = Date.now() + SMOKE_DEADLINE_MS;
  let last = "";
  const poll = async () => {
    if (window.isDestroyed()) return;
    try {
      const state = (await window.webContents.executeJavaScript(probe, false)) as Record<string, unknown>;
      last = JSON.stringify(state);
      if (
        state.ready === true &&
        state.waited === true &&
        (smoke.scheme === undefined || state.scheme === smoke.scheme)
      ) {
        ready(JSON.stringify({ ...state, pageFocus: window.webContents.isFocused() }));
        window.close();
        return;
      }
    } catch {}
    if (Date.now() > deadline) {
      note(`omfp desktop: the shell was not ready: ${last}`);
      fail();
      window.close();
      return;
    }
    setTimeout(poll, 100);
  };
  setTimeout(poll, 100);
}

/**
 * The permissions of the windows' session (DMN-182): only the daemon's top-level page gets any, those of
 * {@link grants}; nothing else in the window.
 */
function pagePermissions(target: Session): void {
  // `requester` is a URL (a check's "origin" is one too, with its trailing slash).
  const decide = (
    contents: Electron.WebContents | null,
    permission: string,
    requester: string,
    mainFrame: boolean,
    media?: string[],
  ) => {
    const origin = contents === null ? undefined : originOf(contents);
    const asking = URL.parse(requester)?.origin ?? "";
    return origin !== undefined && mainFrame && grants(permission, asking, origin, media);
  };
  target.setPermissionRequestHandler((contents, permission, callback, details) => {
    const media = "mediaTypes" in details ? details.mediaTypes : undefined;
    callback(decide(contents, permission, details.requestingUrl ?? "", details.isMainFrame, media));
  });
  target.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    decide(
      contents,
      permission,
      requestingOrigin,
      details.isMainFrame,
      details.mediaType === undefined ? undefined : [details.mediaType],
    ),
  );
}

/** The permissions of the widgets' web pages: {@link GUEST_PERMISSIONS} only, denied by default. */
function guestPermissions(target: Session): void {
  target.setPermissionRequestHandler((_contents, permission, callback) =>
    callback(GUEST_PERMISSIONS.includes(permission)),
  );
  target.setPermissionCheckHandler((_contents, permission) => GUEST_PERMISSIONS.includes(permission));
}

/** Saves downloads in the Downloads folder, numbering names (UI-791): `saves` tells which. */
function downloads(target: Session, saves: (url: string, contents: Electron.WebContents) => boolean): void {
  target.on("will-download", (_event, item, contents) => {
    if (!saves(item.getURL(), contents)) {
      item.cancel();
      return;
    }
    const directory = app.getPath("downloads");
    void mkdir(directory, { recursive: true });
    item.setSavePath(numberedPath(directory, item.getFilename()));
  });
}

/** The macOS app menu (UI-281, UI-282): New Window, editing (Cmd+V needs it), the zoom items. */
function macMenu(windows: Windows): void {
  const zoom = (step: Zoom) => () => {
    const window = windows.focused();
    if (window !== undefined) zoomWindow(window, step);
  };
  const template: MenuItemConstructorOptions[] = [
    { role: "appMenu" },
    {
      label: "File",
      submenu: [
        { label: "New Window", accelerator: "CmdOrCtrl+N", click: () => windows.openBeside(windows.focused(), {}) },
        { role: "close" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { label: "Actual Size", accelerator: "CmdOrCtrl+0", click: zoom("reset") },
        { label: "Zoom In", accelerator: "CmdOrCtrl+=", click: zoom("in") },
        { label: "Zoom Out", accelerator: "CmdOrCtrl+-", click: zoom("out") },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Follows `file` and sends it to the daemon `target` at the start and on every change (UI-091). */
function pushTheme(target: { url: string; token: string }, file: string): void {
  let sent: string | null | undefined;
  const push = () => {
    const css = existsSync(file) ? readFileSync(file, "utf8") : sent === undefined ? undefined : null;
    if (css !== undefined && css !== sent) {
      setTheme(target, css).catch((error: unknown) =>
        note(`omfp desktop: cannot push the theme ${file} to ${target.url}: ${String(error)}`),
      );
      sent = css;
    }
  };
  push();
  setInterval(push, THEME_POLL_MS).unref();
}

/** Runs `omfp desktop <args>`; resolves with the process's exit status. */
export async function runDesktop(args: string[]): Promise<number> {
  const options = parseDesktopArgs(args);
  const smoke = process.env.OMFP_SMOKE;
  if (smoke !== undefined && smoke !== "1" && smoke !== "local") {
    throw new Error(`OMFP_SMOKE must be \`1\` or \`local\`, not \`${smoke}\``);
  }
  const local: LocalDaemon = plan(options.dataDir, options.daemonArgs);
  // Per data directory: the windows' web storage, and the single-instance lock (UI-225).
  app.setPath("userData", join(local.dataDir, "electron"));
  let own: ChildProcess | undefined;
  let spec: WindowSpec;
  if (options.connect !== undefined) {
    const base = connectBase(options.connect);
    if (options.token !== undefined) {
      pushTheme({ url: websocketUrl(base), token: options.token }, themeFile(defaultConfigDir()));
    } else {
      note(`omfp desktop: the theme file of this machine is not pushed to ${base}: pass --token`);
    }
    spec = {
      url: windowUrl(base, options.token, false, options.launch),
      daemon: { base, token: options.token, local: false },
    };
    console.log(browserLine(base, options.token, undefined, process.stdout.isTTY === true));
  } else {
    let found: { address: { host: string; port: number }; token: string | undefined };
    try {
      if (smoke === "1") {
        const started = await startChild(local);
        own = started.child;
        found = started;
      } else {
        const [electron, prefix] = selfCommand(["tray"]);
        found = await findOrStart(local, [electron, ...prefix]);
      }
    } catch (error) {
      if (smoke !== undefined) throw error;
      return startFailure(error, local.dataDir);
    }
    const token = options.token ?? found.token ?? readToken(local.dataDir);
    const base = `http://${formatAddress(found.address)}/`;
    spec = { url: windowUrl(base, token, true, options.launch), daemon: { base, token, local: true } };
    console.log(browserLine(base, token, tokenFile(local.dataDir), process.stdout.isTTY === true));
  }
  const windows = new Windows();
  const smokeWait =
    smoke === undefined ? undefined : { scheme: process.env.OMFP_SMOKE_SCHEME, wait: process.env.OMFP_SMOKE_WAIT };
  const claimed = await claim(
    { protocol: PROTOCOL, version: app.getVersion(), window: spec, smoke: smokeWait },
    local.dataDir,
    (request, client) => windows.request(request, client),
  );
  if (claimed !== "primary") {
    own?.kill();
    return claimed;
  }
  await app.whenReady();
  setupSessions();
  if (process.platform === "darwin") macMenu(windows);
  else Menu.setApplicationMenu(null);
  installWebViews(app, zoomWindow);
  if (process.platform === "linux") {
    void followColorScheme((scheme) => {
      nativeTheme.themeSource = scheme;
    });
  }
  const code = { value: 0 };
  windows.open(spec, smokeWait, { kind: "process", code });
  const done = Promise.withResolvers<number>();
  app.on("window-all-closed", () => done.resolve(code.value));
  const status = await done.promise;
  if (own !== undefined) await stopChild(own);
  return status;
}

/** Stops the smoke test's own daemon and waits for it (it stops with the window, TST-033). */
async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = Promise.withResolvers<void>();
  child.once("exit", () => exited.resolve());
  child.kill("SIGTERM");
  await exited.promise;
}

/** The sessions' rules: permissions (DMN-182), downloads (UI-791), no spell checker downloads. */
function setupSessions(): void {
  const own = session.defaultSession;
  const guests = session.fromPartition(GUEST_PARTITION);
  for (const target of [own, guests]) target.setSpellCheckerEnabled(false);
  // The daemon's top-level page only; nothing for anything else in the window's session.
  pagePermissions(own);
  guestPermissions(guests);
  downloads(own, (url, contents) => savesDownload(url, new URL(contents.getURL()).origin));
  downloads(guests, () => true);
}

/** Opens the window on a page saying why the local daemon did not start (UI-1004); exit status 1 once it closes. */
async function startFailure(error: unknown, dataDir: string): Promise<number> {
  const message = error instanceof Error ? error.message : String(error);
  note(`omfp desktop: ${message}`);
  const log = logFile(dataDir);
  const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n") : [];
  const page = startFailurePage(message, log, lines.slice(-FAILURE_LOG_LINES - 1).join("\n"));
  await app.whenReady();
  const window = new BrowserWindow({ width: 900, height: 700, title: "omfp" });
  const closed = Promise.withResolvers<number>();
  window.on("closed", () => closed.resolve(1));
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`);
  return closed.promise;
}
