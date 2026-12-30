/**
 * `omfp desktop` (M7): Electron windows on the local TypeScript daemon of the data directory, found on its address or
 * started in the background under the tray (D-16, DMN-128), or with `--connect` on another daemon. A window
 * loads the daemon's own UI over http: no bundled assets, no IPC but the web views' bridge (`web-views.ts`). Every
 * window of a data directory runs in one process, the first `omfp desktop`'s, sharing one web storage
 * (`<data>/electron`); a later `omfp desktop` hands its window over and waits for it to close
 * (`instance.ts`). Each window has a title of its own, what its page's `<title>` shows then ` — omfp · <n>` (UI-1231),
 * which its page reports to the daemon with the process id and host, again on every change (UI-1232, PRT-460).
 */

import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Settings } from "@omfp/protocol";
import {
  app,
  BrowserWindow,
  Menu,
  type MenuItemConstructorOptions,
  nativeTheme,
  type Session,
  session,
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
import { followIndex, setTheme, websocketUrl } from "../remote.ts";
import { version } from "../version.ts";
import { serveRelay } from "./cdp.ts";
import { type Client, claim, PROTOCOL, type Request, type SmokeWait, type WindowSpec } from "./instance.ts";
import { mediaDevices, mediaOrigin, SiteMediaPermissions } from "./media-permissions.ts";
import { openExternal } from "./opener.ts";
import { parseDesktopArgs } from "./options.ts";
import {
  allows,
  browserLine,
  connectBase,
  DEFAULT_DESKTOP,
  type DesktopConfig,
  desktopConfig,
  downloadsFolder,
  grants,
  guestPermissionList,
  type Launch,
  linkedThread,
  navigation,
  numberedPath,
  redacted,
  savesDownload,
  savesRemoteExport,
  startFailurePage,
  windowTitle,
  windowUrl,
  type Zoom,
} from "./policy.ts";
import { selfCommand, useProfile } from "./self.ts";
import {
  fillsView,
  GUEST_PARTITION,
  guestHost,
  Host,
  installWebViews,
  mirrorGranted,
  noteCapture,
  pageHost,
  parked,
  watchOwner,
  zoomWindow,
} from "./web-views.ts";

/** How long a smoke window waits for the shell (TST-033). */
const SMOKE_DEADLINE_MS = process.platform === "darwin" ? 180_000 : 60_000;
/** How often a window opened with `--connect` pushes this machine's theme file (UI-091). */
const THEME_POLL_MS = 1_000;
/** The lines of the daemon's log the start-failure page shows. */
const FAILURE_LOG_LINES = 20;

/**
 * The page state a smoke check polls, a function of `wait` (a CSS selector or `null`): the shell is connected and shows
 * its main area, whether `wait` matches, the colour scheme the page sees.
 */
const PROBE = `((wait) => {
  const q = (s) => document.querySelector(s);
  const surface = q("[data-testid=view], [data-testid=welcome]");
  const banner = q("[data-testid=connection-banner]");
  return {
    ready: !!surface && !banner,
    waited: wait === null || !!q(wait),
    scheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    href: location.href,
    documentState: document.readyState,
    visibility: document.visibilityState,
    surface: surface?.dataset.testid ?? null,
    connection: banner?.getAttribute("data-tone") ?? null,
    tokenScreen: !!q("[data-testid=token-screen]"),
    tokenRejected: !!q("[data-testid=token-rejected]"),
    rtcPeerConnection: typeof RTCPeerConnection,
    notification: typeof Notification === "function" ? Notification.permission : "undefined",
    mediaDevices: typeof navigator.mediaDevices,
    webViews: typeof window.__omfpWebViews,
    smoke: document.body.dataset.smoke ?? null,
    desktop: window.omfpDesktop ?? null,
  };
})`;

/** Who waits for a window. */
type Owner = { kind: "process"; code: { value: number } } | { kind: "client"; client: Client } | { kind: "nobody" };

/** An open window. */
interface Shown {
  owner: Owner;
  daemon: WindowSpec["daemon"];
  host: Host;
  code: number;
}

/** What a process follows of a daemon its windows show: the agents' DevTools relay and the desktop settings. */
interface Followed {
  stop(): void;
  desktop?: DesktopConfig;
}

/** The windows of this process. */
class Windows {
  readonly #shown = new Map<BrowserWindow, Shown>();
  /** The daemons of the windows, by base URL. */
  readonly #daemons = new Map<string, Followed>();
  /** The number of the next window (UI-1231), never reused. */
  #number = 1;

  /** Opens a window on `spec` for `owner` (on the main thread, once the app is ready). */
  open(spec: WindowSpec, smoke: SmokeWait | undefined, owner: Owner): BrowserWindow {
    const url = new URL(spec.url);
    const origin = url.protocol === "data:" ? "null" : url.origin;
    const number = this.#number++;
    const title = windowTitle(number);
    const window = new BrowserWindow({
      width: 1280,
      height: 800,
      title,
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
    const host = new Host(window, origin, accent, { host: hostname(), pid: process.pid, title });
    const contents = window.webContents;
    // UI-1231: the page's `<title>` leads the window's, whose suffix tells the windows apart; a title Chromium made of
    // the URL is no title.
    window.on("page-title-updated", (event, page, explicitSet) => {
      event.preventDefault();
      host.retitle(windowTitle(number, explicitSet ? page : ""));
    });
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
      if (sort === "external") openExternal(event.url);
    };
    contents.on("will-frame-navigate", leave);
    contents.on("will-redirect", leave);
    contents.setWindowOpenHandler(({ url: target }) => {
      const thread = linkedThread(target, origin);
      if (thread !== undefined) {
        const root = new URL(target).pathname === "/";
        setImmediate(() => this.openBeside(window, root ? { thread, root: true } : { thread }));
      } else if (navigation(target, origin) === "external") openExternal(target);
      return { action: "deny" };
    });
    // The keys go to the page from the start.
    contents.on("did-finish-load", () => contents.focus());
    contents.on("render-process-gone", () =>
      window.loadURL(home).catch((error: unknown) => note(`omfp desktop: cannot reload the window: ${String(error)}`)),
    );
    const shown: Shown = { owner, daemon: spec.daemon, host, code: 0 };
    this.#shown.set(window, shown);
    window.on("closed", () => {
      this.#shown.delete(window);
      this.#closed(shown);
      this.#unfollow();
    });
    if (owner.kind === "client") {
      owner.client.send({ kind: "opened", pid: process.pid });
      owner.client.onGone(() => {
        if (!window.isDestroyed()) window.close();
      });
    }
    window.loadURL(spec.url).catch((error: unknown) => {
      const token = spec.daemon?.token;
      note(`omfp desktop: cannot load ${redacted(spec.url, token)}: ${redacted(String(error), token)}`);
    });
    if (spec.daemon?.token !== undefined) this.#follow(spec.daemon.base, spec.daemon.token, host);
    if (smoke !== undefined) {
      // Report renderer startup errors in the process owning the smoke window, including a handed-over window.
      contents.on("console-message", (event) => {
        if (event.level === "error") note(`omfp desktop renderer: ${redacted(event.message, spec.daemon?.token)}`);
      });
      smokeCheck(
        window,
        smoke,
        spec.daemon?.token,
        (state) => this.#ready(shown, state),
        () => {
          shown.code = 1;
        },
      );
    }
    return window;
  }

  /** One more window on the daemon of `window`, on what `launch` names. */
  openBeside(window: BrowserWindow | undefined, launch: Launch): void {
    const daemon = (window === undefined ? undefined : this.#shown.get(window)) ?? [...this.#shown.values()][0];
    if (daemon?.daemon === undefined) {
      note("omfp desktop: no new window beside a window on no daemon");
      return;
    }
    const { base, token, local } = daemon.daemon;
    this.open({ url: windowUrl(base, token, local, launch), daemon: daemon.daemon }, undefined, { kind: "nobody" });
  }

  /** A launch asked for a window. */
  request(request: Request, client: Client): void {
    if (request.version !== version()) {
      note(`omfp desktop: a window of omfp ${request.version} opens in this omfp ${version()} process`);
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

  /**
   * Follows the daemon at `base` for `host`'s window, once per daemon: its relay for the agents, and `ui.desktop` of
   * its settings (UI-1100) for every window on it.
   */
  #follow(base: string, token: string, host: Host): void {
    const known = this.#daemons.get(base);
    if (known !== undefined) {
      if (known.desktop !== undefined) host.applyDesktopPolicy(known.desktop);
      return;
    }
    const followed: Followed = { stop: () => {} };
    const apply = (settings: Settings) => {
      followed.desktop = {
        ...desktopConfig(settings.ui.desktop),
        ...(settings.remoteIndexes && { remoteIndexes: settings.remoteIndexes }),
      };
      for (const shown of this.#shown.values()) {
        if (shown.daemon?.base === base) shown.host.applyDesktopPolicy(followed.desktop);
      }
    };
    const stopRelay = serveRelay(base, token);
    const unfollow = followIndex(
      { url: websocketUrl(base), token },
      {
        state: (state) => apply(state.settings),
        event(event) {
          if (event.kind === "settings_changed") apply(event.settings);
        },
        stale: () => {
          delete followed.desktop;
          for (const shown of this.#shown.values()) {
            if (shown.daemon?.base === base) shown.host.invalidateDesktopPolicy();
          }
        },
        failed: (error) => note(`omfp desktop: cannot follow the settings of ${base}: ${error.message}`),
      },
    );
    followed.stop = () => {
      stopRelay();
      unfollow();
    };
    this.#daemons.set(base, followed);
  }

  /** Stops following the daemons no window shows any more. */
  #unfollow(): void {
    const bases = new Set([...this.#shown.values()].map((shown) => shown.daemon?.base));
    for (const [base, followed] of this.#daemons) {
      if (bases.has(base)) continue;
      followed.stop();
      this.#daemons.delete(base);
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
 * state (with `pageFocus`) and closes the window like the user would, else fails it after the deadline.
 */
function smokeCheck(
  window: BrowserWindow,
  smoke: SmokeWait,
  token: string | undefined,
  ready: (state: string) => void,
  fail: () => void,
): void {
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
        ready(JSON.stringify({ ...state, pageFocus: window.webContents.isFocused(), title: window.getTitle() }));
        window.close();
        return;
      }
    } catch (error) {
      // The page is not there yet (loading, reloading): the next poll asks again, until the deadline.
      last = String(error);
    }
    if (Date.now() > deadline) {
      note(`omfp desktop: the shell was not ready: ${redacted(last, token)}`);
      fail();
      window.close();
      return;
    }
    setTimeout(poll, 100);
  };
  setTimeout(poll, 100);
}

/**
 * The main app follows pagePermissions (UI-1100). An authenticated import may additionally ask for
 * the microphone (UI-1728), never the camera. Do not silently give it the main page's media grant.
 */
function pagePermissions(target: Session, sites: SiteMediaPermissions): void {
  // `requester` is a URL (a check's "origin" is one too, with its trailing slash).
  const decide = (
    contents: Electron.WebContents | null,
    permission: string,
    requester: string,
    mainFrame: boolean,
    media?: string[],
  ) => {
    const host = contents === null ? undefined : pageHost(contents);
    const asking = URL.parse(requester)?.origin ?? "";
    if (!host) return false;
    if (mainFrame) return grants(permission, asking, host.origin, media, host.desktop.pagePermissions);
    if (asking !== host.remotePanel) return false;
    if (permission === "clipboard-sanitized-write") return host.desktop.pagePermissions.includes(permission);
    return (
      permission === "media" &&
      media?.length === 1 &&
      media[0] === "audio" &&
      host.desktop.pagePermissions.includes("microphone") &&
      (host.desktop.webPermissions?.includes("microphone") ?? sites.decision(asking, ["microphone"]) === true)
    );
  };
  target.setPermissionRequestHandler((contents, permission, callback, details) => {
    const media = "mediaTypes" in details ? details.mediaTypes : undefined;
    if (!details.isMainFrame && permission === "media" && contents && !contents.isDestroyed()) {
      const host = pageHost(contents);
      const origin = host?.remotePanel;
      if (
        !host ||
        !origin ||
        !host.window.isFocused() ||
        mediaOrigin(details.requestingUrl, origin, true) !== origin ||
        ("securityOrigin" in details &&
          details.securityOrigin !== undefined &&
          mediaOrigin(details.securityOrigin, origin, true) !== origin) ||
        media?.length !== 1 ||
        media[0] !== "audio" ||
        !host.desktop.pagePermissions.includes("microphone")
      )
        return callback(false);
      if (host.desktop.webPermissions !== undefined)
        return callback(host.desktop.webPermissions.includes("microphone"));
      const saved = sites.decision(origin, ["microphone"]);
      if (saved !== undefined) return callback(saved);
      const controller = new AbortController();
      const cancel = () => controller.abort();
      contents.on("did-start-navigation", cancel);
      contents.once("destroyed", cancel);
      void host
        .askForMedia(origin, ["microphone"], controller.signal)
        .then((answer) => {
          if (
            !answer ||
            controller.signal.aborted ||
            host.remotePanel !== origin ||
            !host.desktop.pagePermissions.includes("microphone") ||
            host.desktop.webPermissions !== undefined
          )
            return false;
          if (answer.remember) sites.remember(origin, ["microphone"], answer.allowed);
          return answer.allowed;
        })
        .finally(() => {
          contents.off("did-start-navigation", cancel);
          contents.off("destroyed", cancel);
        })
        .then(callback, () => callback(false));
      return;
    }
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

/** The widgets' web pages follow their window's policy, with site prompts for default media access (UI-1708). */
function guestPermissions(target: Session, sites: SiteMediaPermissions): void {
  const pending = new Set<BrowserWindow>();
  const pendingOrigins = new Set<string>();
  target.setPermissionRequestHandler((contents, permission, answer, details) => {
    // A kept page that captures camera or microphone closes rather than wait unseen once no window shows it (UI-1724).
    const callback = (granted: boolean) => {
      if (granted && permission === "media" && contents !== null && !contents.isDestroyed()) noteCapture(contents);
      answer(granted);
    };
    // A window's live mirror of a native view (UI-1722): Chromium asks the captured page's session.
    if (
      permission === "display-capture" &&
      details.isMainFrame &&
      contents !== null &&
      !contents.isDestroyed() &&
      mirrorGranted(contents, true, "securityOrigin" in details ? details.securityOrigin : undefined)
    )
      return callback(true);
    const host = contents === null || contents.isDestroyed() ? undefined : guestHost(contents);
    // A kept page no window shows gets nothing until one does: its last window's settings may be stale (UI-1724).
    if (contents !== null && !contents.isDestroyed() && parked(contents)) return callback(false);
    const types = "mediaTypes" in details ? details.mediaTypes : undefined;
    if (contents?.isDestroyed()) return callback(false);
    if (permission === "media" && (contents === null || !host?.desktopPolicyReady)) return callback(false);
    if ((permission === "fullscreen" || permission === "automatic-fullscreen") && host?.mediaPromptPending)
      return callback(false);
    if (
      permission === "media" &&
      host !== undefined &&
      contents !== null &&
      host.desktop.webPermissions === undefined
    ) {
      const origin = mediaOrigin(details.requestingUrl, contents.getURL(), details.isMainFrame);
      const devices = mediaDevices(types);
      if (origin === undefined || devices === undefined) return callback(false);
      if (
        "securityOrigin" in details &&
        details.securityOrigin !== undefined &&
        mediaOrigin(details.securityOrigin, origin, true) !== origin
      )
        return callback(false);
      const saved = sites.decision(origin, devices);
      if (saved !== undefined) return callback(saved);
      // A kept page no window shows has nobody to ask (UI-1724).
      if (parked(contents) || host.window.isDestroyed()) return callback(false);
      const window = host.window;
      if (!window.isFocused() || pending.has(window) || pendingOrigins.has(origin)) return callback(false);
      pending.add(window);
      pendingOrigins.add(origin);
      const undecided = devices.filter((device) => sites.decision(origin, [device]) === undefined);
      const controller = new AbortController();
      const abort = () => controller.abort();
      const navigating = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
        if (event.isMainFrame && !event.isSameDocument) abort();
      };
      contents.on("did-start-navigation", navigating);
      // A navigation could already have started just before the request.
      contents.once("did-navigate", abort);
      contents.once("destroyed", abort);
      contents.once("render-process-gone", abort);
      // Its page moving to another window or to none moots the prompt in this one (UI-1724).
      const unwatch = watchOwner(contents, abort);
      void host
        .askForMedia(origin, undecided, controller.signal)
        .then(
          (answer) => {
            if (
              answer === undefined ||
              controller.signal.aborted ||
              contents.isDestroyed() ||
              guestHost(contents) !== host ||
              parked(contents) ||
              !host.desktopPolicyReady ||
              host.desktop.webPermissions !== undefined ||
              mediaOrigin(origin, contents.getURL(), true) !== origin
            )
              return false;
            if (answer.remember) {
              try {
                sites.remember(origin, undecided, answer.allowed);
              } catch (error) {
                note(`omfp desktop: could not remember media permission: ${String(error)}`);
              }
            }
            return answer.allowed;
          },
          () => false,
        )
        .finally(() => {
          unwatch();
          pending.delete(window);
          pendingOrigins.delete(origin);
          if (!contents.isDestroyed()) {
            contents.off("did-start-navigation", navigating);
            contents.off("did-navigate", abort);
            contents.off("destroyed", abort);
            contents.off("render-process-gone", abort);
          }
        })
        .then(callback);
      return;
    }
    const composited = host !== undefined && contents !== null && fillsView(contents);
    const granted = allows(guestPermissionList(host?.desktop, composited), permission, types);
    if (granted && permission === "fullscreen" && composited && contents !== null)
      host.grantGuestFullscreen(contents, () => callback(true));
    else callback(granted);
  });
  target.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    if (contents?.isDestroyed()) return false;
    if (
      permission === "display-capture" &&
      details.isMainFrame &&
      contents !== null &&
      mirrorGranted(contents, false, details.securityOrigin)
    )
      return true;
    if (contents !== null && parked(contents)) return false;
    const host = contents === null ? undefined : guestHost(contents);
    const types = details.mediaType === undefined ? undefined : [details.mediaType];
    if (permission === "media" && (contents === null || !host?.desktopPolicyReady)) return false;
    if ((permission === "fullscreen" || permission === "automatic-fullscreen") && host?.mediaPromptPending)
      return false;
    if (
      permission === "media" &&
      host !== undefined &&
      contents !== null &&
      host.desktop.webPermissions === undefined
    ) {
      const origin = mediaOrigin(details.securityOrigin ?? requestingOrigin, contents.getURL(), details.isMainFrame);
      const devices = mediaDevices(types);
      return origin !== undefined && devices !== undefined && sites.decision(origin, devices) === true;
    }
    return allows(
      guestPermissionList(host?.desktop, host !== undefined && contents !== null && fillsView(contents)),
      permission,
      types,
    );
  });
}

/** The paths of the downloads running in either session: a name another one took is numbered as an existing file. */
const saving = new Set<string>();

/**
 * Saves downloads in the folder of `ui.desktop.downloads` of the window asking (UI-791, UI-1100), numbering names,
 * downloads still running in any session included ({@link saving}): `saves` tells which, `host` the window.
 */
function downloads(
  target: Session,
  saves: (url: string, contents: Electron.WebContents, file: string, mime: string) => boolean,
  host: (contents: Electron.WebContents) => Host | undefined,
): void {
  target.on("will-download", (_event, item, contents) => {
    if (!saves(item.getURL(), contents, item.getFilename(), item.getMimeType())) {
      item.cancel();
      return;
    }
    const setting = (host(contents)?.desktop ?? DEFAULT_DESKTOP).downloads;
    const folder = downloadsFolder(setting, app.getPath("home"), app.getPath("downloads"));
    try {
      mkdirSync(folder, { recursive: true });
    } catch (error) {
      note(`omfp desktop: no download into ${folder}: ${error instanceof Error ? error.message : String(error)}`);
      item.cancel();
      return;
    }
    const path = numberedPath(folder, item.getFilename(), (taken) => saving.has(taken) || existsSync(taken));
    saving.add(path);
    item.once("done", () => saving.delete(path));
    item.setSavePath(path);
  });
}

/** The macOS app menu: New Window, editing (Cmd+V needs it), the zoom items. */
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
  // Per data directory: the windows' web storage, and the single-instance lock (UI-1101).
  useProfile(join(local.dataDir, "electron"));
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
    { protocol: PROTOCOL, version: version(), window: spec, smoke: smokeWait },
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
  const sites = new SiteMediaPermissions(join(app.getPath("userData"), "site-media-permissions.json"));
  pagePermissions(own, sites);
  guestPermissions(guests, sites);
  downloads(
    own,
    (url, contents, file, mime) =>
      savesDownload(url, new URL(contents.getURL()).origin) ||
      savesRemoteExport(url, file, pageHost(contents)?.remotePanel, mime),
    pageHost,
  );
  downloads(guests, () => true, guestHost);
}

/** Opens the window on a page saying why the local daemon did not start; exit status 1 once it closes. */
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
