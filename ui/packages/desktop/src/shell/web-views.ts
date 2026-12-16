/**
 * The main process's side of the widgets' web pages (UI-682..UI-698; the window's script is `window-preload.cjs`, the
 * pages' `guest-preload.cjs`). A `<webview>` per `WebView` placeholder, composited into omfp's page; each is bound to
 * its placeholder (its scripts, channel and new windows, UI-687, UI-696) before it loads the widget's page, and only
 * ever shows web pages off the daemon. A page's `window.open` with window features (a sign-in popup), in a view whose
 * widget opens new windows itself, gets a native view of its own (UI-698): the popup keeps its `window.opener` and
 * the opener a live handle on it; it waits hidden under a token the widget gets with `onOpenWindow` until a
 * placeholder with that `data-popup` adopts it, or `ui.desktop.popupWait` passed (UI-1100). Native views are always on
 * top of the page, so while omfp's UI covers one it hides behind a capture of itself (S-16's freeze). Native shortcuts
 * (UI-1611) go from the guest's keyboard input to the owning placeholder, never through the guest's script channel.
 */

import { randomBytes } from "node:crypto";
import type { DesktopWindow } from "@omfp/protocol";
import {
  webContents as allWebContents,
  type BrowserWindow,
  type ContextMenuParams,
  ipcMain,
  type WebContents,
  WebContentsView,
  type WebPreferences,
} from "electron";
import type { MediaDevice } from "./media-permissions.ts";
import { openExternal } from "./opener.ts";
import { DEFAULT_DESKTOP, type DesktopConfig, guestNavigation, navigation, type Zoom, zoomed } from "./policy.ts";

/** What a placeholder asks of its view (its `data-setup`). */
export interface Setup {
  scripts: string[];
  channel: boolean;
  windows: boolean;
}

/** The session of every widget page: one cookie jar for the pages of every window of the data directory. */
export const GUEST_PARTITION = "persist:omfp-web";
/** How long a frozen view waits for the page to show its capture before it hides anyway. */
const CAPTURE_TIMEOUT_MS = 250;
const MAX_MESSAGE = 1 << 20;
const MEDIA_PROMPT_TIMEOUT_MS = 60_000;
// Also enforced by the renderer starting at mount: a click already aimed at the guest must not grant access.
const MEDIA_PROMPT_GUARD_MS = 500;

interface MediaPrompt {
  id: string;
  origin: string;
  devices: readonly MediaDevice[];
}

interface MediaAnswer {
  allowed: boolean;
  remember: boolean;
}
/** How much a popup may post before a placeholder adopts it; later posts are dropped. */
const MAX_HELD = 4 * MAX_MESSAGE;

const guestPreload = new URL("./guest-preload.cjs", import.meta.url).pathname;

/**
 * The preferences of every widget page, whoever made its `<webview>`, and of its popups. No partition: a `<webview>`
 * gets its own from its attributes ({@link GUEST_PARTITION}), a popup stays in its opener's session (with a partition
 * given there, the opener's main frame was seen to find nothing in itself once it had a popup).
 */
export function guestPreferences(): WebPreferences {
  return {
    preload: guestPreload,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    spellcheck: false,
  };
}

/** A widget page: the placeholder it reports to and what it was set up with. */
interface Guest {
  id: string;
  setup: Setup;
  host: Host;
  /** A popup's posts before a placeholder adopted it, delivered to the one that does (UI-698). */
  held?: string[];
}

/** A popup's native view, waiting for a placeholder or placed over one. */
interface Popup {
  view: WebContentsView;
  /** Its placeholder once adopted. */
  id: string | undefined;
  timer: NodeJS.Timeout | undefined;
  frozen: number;
  generation: number;
  hidden: boolean;
  /** Its page's finds in flight: Electron's request id → the key the window's script awaits. */
  finds: Map<number, number>;
}

/** A slot of a native view as the window's script reports it (CSS pixels of the page). */
interface Slot {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  visible: boolean;
  covered: boolean;
}

interface Shortcut {
  id: string;
  key: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  meta?: boolean;
}

/** A visible owner's registration, separate from the guest's script and message setup. */
interface ShortcutRegistration {
  id: string;
  setup: string;
  keys: Shortcut[];
}

function shortcutKeys(setup: string): Shortcut[] {
  if (setup.length > 16_384) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(setup);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (key: Partial<Shortcut> | null): key is Shortcut =>
      typeof key?.id === "string" &&
      key.id !== "" &&
      typeof key.key === "string" &&
      key.key !== "" &&
      [key.ctrl, key.alt, key.shift, key.meta].every((value) => value === undefined || typeof value === "boolean"),
  );
}

const guests = new Map<number, Guest>();
const hosts = new Map<number, Host>();

/** The web pages of one window. */
export class Host {
  readonly window: BrowserWindow;
  /** The daemon's origin: its page is the only one with the bridge. */
  readonly origin: string;
  /** The system accent (UI-512), when the platform has one. */
  readonly accent: string | undefined;
  /** The native window as the page reports it (UI-1232, PRT-460): the shell's machine and process, the title. */
  #native: DesktopWindow;
  /** The desktop settings of its daemon (UI-1100), as the daemon's index last said them. */
  desktop: DesktopConfig = DEFAULT_DESKTOP;
  /** Until an authenticated settings snapshot arrives, guest media must fail closed (UI-1708). */
  desktopPolicyReady = false;

  #mediaUiReady = false;
  #media: { id: string; allowAfter: number; finish: (answer?: MediaAnswer) => void } | undefined;

  /** Waiting popups by token, and adopted ones by placeholder. */
  readonly #waiting = new Map<string, Popup>();
  readonly #placed = new Map<string, Popup>();
  readonly #captured = new Map<string, () => void>();
  readonly #shortcuts = new Map<number, ShortcutRegistration>();
  /** The composited guest that took the window from windowed mode into HTML fullscreen (UI-1613). */
  #fullscreenGuest: number | undefined;

  constructor(window: BrowserWindow, origin: string, accent: string | undefined, native: DesktopWindow) {
    this.window = window;
    this.origin = origin;
    this.accent = accent;
    this.#native = native;
    const contents = window.webContents;
    const id = contents.id;
    hosts.set(id, this);
    // A new document of the window (a reload, `:app`, the page back after a crash) has none of the placeholders its
    // popups were waiting for or placed over: they close with the old one.
    const reset = () => {
      this.mediaUiReady(false);
      this.#restoreGuestFullscreen();
      this.#closePopups();
    };
    contents.on("did-navigate", reset);
    contents.on("render-process-gone", reset);
    window.on("blur", () => this.#media?.finish());
    contents.on("enter-html-full-screen", () => this.#media?.finish());
    window.on("leave-full-screen", () => {
      this.#fullscreenGuest = undefined;
    });
    contents.once("destroyed", () => {
      this.mediaUiReady(false);
      hosts.delete(id);
      this.#closePopups();
    });
  }

  applyDesktopPolicy(config: DesktopConfig): void {
    this.desktop = config;
    this.desktopPolicyReady = true;
    if (config.webPermissions !== undefined) this.#media?.finish();
  }

  invalidateDesktopPolicy(): void {
    this.desktopPolicyReady = false;
    this.#media?.finish();
  }

  mediaUiReady(ready: boolean): void {
    this.#mediaUiReady = ready;
    if (!ready) this.#media?.finish();
  }

  get mediaPromptPending(): boolean {
    return this.#media !== undefined;
  }

  answerMediaPrompt(id: string, answer: MediaAnswer): void {
    const pending = this.#media;
    if (pending?.id !== id) return;
    if ((answer.allowed || answer.remember) && (!this.window.isFocused() || performance.now() < pending.allowAfter))
      return;
    pending.finish(answer);
  }

  /** Only the authenticated app page owns a media prompt; no guest `post`/message reaches this path. */
  async askForMedia(
    origin: string,
    devices: readonly MediaDevice[],
    signal: AbortSignal,
  ): Promise<MediaAnswer | undefined> {
    const contents = this.window.webContents;
    if (!this.#mediaUiReady || this.#media !== undefined || contents.isDestroyed() || signal.aborted) return undefined;
    const prompt: MediaPrompt = { id: randomBytes(16).toString("hex"), origin, devices };
    return new Promise((resolve) => {
      const abort = () => finish();
      const finish = (answer?: MediaAnswer) => {
        if (this.#media?.id !== prompt.id) return;
        this.#media = undefined;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        resolve(answer);
        try {
          if (!contents.isDestroyed()) contents.send("omfp:media-prompt", null);
        } catch {
          // The renderer can disappear while the decision is being delivered.
        }
      };
      const timer = setTimeout(abort, MEDIA_PROMPT_TIMEOUT_MS);
      const pending = { id: prompt.id, allowAfter: Infinity, finish };
      this.#media = pending;
      signal.addEventListener("abort", abort, { once: true });
      // A composited fullscreen guest is in Chromium's top layer, above any ordinary app dialog.
      void contents
        .executeJavaScript("document.fullscreenElement ? document.exitFullscreen() : undefined", false)
        .then(() => {
          if (this.#media !== pending) return;
          if (!this.window.isFocused()) return finish();
          contents.focus();
          pending.allowAfter = performance.now() + MEDIA_PROMPT_GUARD_MS;
          contents.send("omfp:media-prompt", prompt);
        })
        .catch(() => finish());
    });
  }

  /** The permission callback enters HTML fullscreen synchronously in Electron, before the native transition settles. */
  grantGuestFullscreen(contents: WebContents, grant: () => void): void {
    if (this.#fullscreenGuest !== undefined || this.window.isFullScreen() || this.window.isSimpleFullScreen()) {
      grant();
      return;
    }
    const id = contents.id;
    const entered = () => {
      this.#fullscreenGuest = id;
    };
    contents.once("enter-html-full-screen", entered);
    try {
      grant();
    } finally {
      contents.removeListener("enter-html-full-screen", entered);
    }
  }

  /** Electron normally exits native fullscreen for a guest, but not when the fullscreen contents disappear. */
  #restoreGuestFullscreen(id = this.#fullscreenGuest): void {
    if (id === undefined || this.#fullscreenGuest !== id) return;
    this.#fullscreenGuest = undefined;
    if (!this.window.isDestroyed()) this.window.setFullScreen(false);
  }

  watchGuestFullscreen(contents: WebContents): void {
    const id = contents.id;
    contents.on("leave-html-full-screen", () => {
      if (this.#fullscreenGuest === id) this.#fullscreenGuest = undefined;
    });
    contents.on("render-process-gone", () => this.#restoreGuestFullscreen(id));
    contents.once("destroyed", () => this.#restoreGuestFullscreen(id));
  }

  /** The native window as the page reports it (UI-1232, PRT-460): the shell's machine and process, the title. */
  get native(): DesktopWindow {
    return this.#native;
  }

  /**
   * Gives the window the title `title` (UI-1231) and tells its page, which reports it again (UI-1232); the same title
   * changes nothing.
   */
  retitle(title: string): void {
    if (title === this.#native.title || this.window.isDestroyed()) return;
    this.#native = { ...this.#native, title };
    this.window.setTitle(title);
    this.window.webContents.send("omfp:desktop", this.#native);
  }

  #closePopups(): void {
    const popups = [...this.#waiting.values(), ...this.#placed.values()];
    this.#waiting.clear();
    this.#placed.clear();
    this.#captured.clear();
    this.#shortcuts.clear();
    for (const popup of popups) {
      popup.view.setVisible(false);
      closePopup(popup);
    }
  }

  /** Calls the window's script: `__omfpWebViews[name](...args)`. */
  report(name: string, ...args: unknown[]): void {
    const call = `window.__omfpWebViews?.${name}(${args.map((arg) => JSON.stringify(arg) ?? "null").join(",")})`;
    // Best effort: a window whose page is gone or reloading has nobody to tell.
    this.window.webContents.executeJavaScript(call, false).catch(() => {});
  }

  /** The widget pages of this window: every bound `<webview>` and adopted popup. */
  pages(): WebContents[] {
    return [...guests.entries()]
      .filter(([, guest]) => guest.host === this)
      .map(([id]) => allWebContents.fromId(id))
      .filter((contents): contents is WebContents => contents !== undefined && !contents.isDestroyed());
  }

  /**
   * A popup of `opener` (UI-698): its view waits, hidden, for a placeholder to adopt it under the returned token.
   * `preferences` are those Electron made for it: a view on existing web contents sets theirs to its own.
   */
  #popup(opener: Guest, contents: WebContents, preferences: WebPreferences | undefined): string {
    const token = randomBytes(12).toString("hex");
    const view = new WebContentsView({
      webContents: contents,
      ...(preferences === undefined ? {} : { webPreferences: preferences }),
    });
    view.setVisible(false);
    const popup: Popup = {
      view,
      id: undefined,
      timer: undefined,
      frozen: 0,
      generation: 0,
      hidden: true,
      finds: new Map(),
    };
    // Its page runs its opener's scripts; it posts through its opener's channel, to the placeholder adopting it (what
    // it posts before is held for that one).
    guests.set(contents.id, { id: "", setup: opener.setup, host: this, held: [] });
    contents.on("found-in-page", (_event, result) => {
      const key = popup.finds.get(result.requestId);
      if (!result.finalUpdate || key === undefined || popup.id === undefined) return;
      popup.finds.delete(result.requestId);
      this.report("answered", popup.id, key, { matches: result.matches, active: result.activeMatchOrdinal });
    });
    popup.timer = setTimeout(() => {
      this.#waiting.delete(token);
      closePopup(popup);
    }, this.desktop.popupWaitMs);
    this.#waiting.set(token, popup);
    watchGuest(contents, this);
    contents.on("destroyed", () => {
      // A popup is no `<webview>`: nothing else forgets it (its setup, its host, what it held).
      guests.delete(contents.id);
      this.#waiting.delete(token);
      if (popup.id !== undefined && this.#placed.get(popup.id) === popup) {
        this.#placed.delete(popup.id);
        this.report("closed", popup.id);
      }
      if (!this.window.isDestroyed()) this.window.contentView.removeChildView(view);
    });
    return token;
  }

  /** Placeholder `id` adopts the popup waiting under `token`. */
  adopt(id: string, token: string): number | undefined {
    const popup = this.#waiting.get(token);
    if (popup === undefined) return undefined;
    this.#waiting.delete(token);
    clearTimeout(popup.timer);
    popup.id = id;
    this.#placed.set(id, popup);
    const guest = guests.get(popup.view.webContents.id);
    this.window.contentView.addChildView(popup.view);
    // Where its page is already, and that it loaded, unless it has not committed one yet or still loads: its own
    // navigation and load report those then.
    const contents = popup.view.webContents;
    const history = contents.navigationHistory;
    if (contents.getURL() !== "") {
      this.report("navigated", id, contents.getURL(), history.canGoBack(), history.canGoForward());
      if (!contents.isLoading()) this.report("loaded", id);
    }
    if (guest !== undefined) {
      guest.id = id;
      for (const text of guest.held ?? []) this.report("message", id, text);
      delete guest.held;
    }
    return contents.id;
  }

  /** The latest visible shortcut owners, reported by the authenticated window preload. */
  #registerShortcuts(registrations: unknown[]): void {
    this.#shortcuts.clear();
    for (const item of registrations) {
      if (typeof item !== "object" || item === null) continue;
      const { id, guestId, setup } = item as Record<string, unknown>;
      if (typeof id !== "string" || typeof guestId !== "number" || typeof setup !== "string") continue;
      const guest = guests.get(guestId);
      if (guest?.host !== this || guest.id !== id || id === "") continue;
      const keys = shortcutKeys(setup);
      if (keys.length > 0) this.#shortcuts.set(guestId, { id, setup, keys });
    }
  }

  /** Consume only a registered keydown from the focused guest. Dispatch to its owner, not to the app's keymap. */
  shortcut(contents: WebContents, event: Electron.Event, input: Electron.Input): void {
    if (input.type !== "keyDown" || input.isComposing) return;
    const registration = this.#shortcuts.get(contents.id);
    const guest = guests.get(contents.id);
    if (registration === undefined || guest?.host !== this || guest.id !== registration.id) return;
    if (!this.window.isFocused() || !this.window.isVisible() || !contents.isFocused()) return;
    if (contents.getType() !== "webview") {
      const popup = this.#placed.get(guest.id);
      if (popup?.view.webContents !== contents || popup.hidden || popup.frozen !== 0) return;
    }
    const key = input.key.toLowerCase();
    const shortcut = registration.keys.find(
      (candidate) =>
        candidate.key.toLowerCase() === key &&
        (candidate.ctrl === true) === input.control &&
        (candidate.alt === true) === input.alt &&
        (candidate.shift === true) === input.shift &&
        (candidate.meta === true) === input.meta,
    );
    if (shortcut === undefined) return;
    // Electron needs the decision now. If the owner changes before the IPC arrives, the renderer must drop the
    // notification rather than act on stale focus or visibility; the already consumed key cannot be replayed.
    event.preventDefault();
    if (!input.isAutoRepeat) {
      this.window.webContents.send("omfp:shortcut", guest.id, contents.id, registration.setup, shortcut.id);
    }
  }

  /** What the window's script posts about the native views: their slots, a capture on screen, a command, a disposal. */
  views(message: Record<string, unknown>): void {
    if (Array.isArray(message.slots)) {
      this.#place(message.slots as Slot[]);
      this.#registerShortcuts(Array.isArray(message.shortcuts) ? message.shortcuts : []);
      return;
    }
    if (typeof message.captured === "string") {
      const key = `${message.captured}/${String(message.generation)}`;
      this.#captured.get(key)?.();
      this.#captured.delete(key);
      return;
    }
    const popup = typeof message.id === "string" ? this.#placed.get(message.id) : undefined;
    if (popup === undefined) return;
    if (message.dispose === true) {
      // Its placeholder went (UI-698): the page closes, its opener sees it `closed`.
      this.#placed.delete(String(message.id));
      if (popup.view.webContents.isFocused()) this.window.webContents.focus();
      popup.view.setVisible(false);
      closePopup(popup);
      return;
    }
    const contents = popup.view.webContents;
    if (typeof message.load === "string") {
      // Its widget's new URL (a web page off the daemon, UI-671), unless its page is there already.
      if (message.load !== contents.getURL() && guestNavigation(message.load, this.origin)) {
        // A failed load shows in the page itself (or was superseded by a newer one).
        contents.loadURL(message.load).catch(() => {});
      }
      return;
    }
    const key = typeof message.key === "number" ? message.key : undefined;
    const find = message.find as { text?: unknown; forward?: unknown; matchCase?: unknown; next?: unknown } | undefined;
    if (key !== undefined && typeof find?.text === "string" && find.text !== "") {
      const options = {
        forward: find.forward !== false,
        matchCase: find.matchCase === true,
        findNext: find.next === true,
      };
      popup.finds.set(contents.findInPage(find.text, options), key);
      return;
    }
    if (key !== undefined && typeof message.css === "string") {
      const answer = () => this.report("answered", String(message.id), key, null);
      contents.insertCSS(message.css).then(answer, answer);
      return;
    }
    if (message.stopFind === true) {
      contents.stopFindInPage("clearSelection");
      return;
    }
    if (message.command === "back") contents.navigationHistory.goBack();
    else if (message.command === "forward") contents.navigationHistory.goForward();
    else if (message.command === "reload") contents.reload();
    else if (message.command === "focus" && !popup.hidden) contents.focus();
    else if (message.command === "blur" && contents.isFocused()) this.window.webContents.focus();
    else if (typeof message.post === "string" && message.post.length <= MAX_MESSAGE)
      contents.send("omfp:deliver", message.post);
    else if (message.edit === "cut") contents.cut();
    else if (message.edit === "copy") contents.copy();
    else if (message.edit === "paste") contents.paste();
    else if (message.edit === "selectAll") contents.selectAll();
  }

  #place(slots: Slot[]): void {
    const zoom = this.window.webContents.getZoomFactor();
    for (const slot of slots) {
      const popup = this.#placed.get(slot.id);
      if (popup === undefined) continue;
      popup.view.setBounds({
        x: Math.round(slot.x * zoom),
        y: Math.round(slot.y * zoom),
        width: Math.max(0, Math.round(slot.w * zoom)),
        height: Math.max(0, Math.round(slot.h * zoom)),
      });
      if (!slot.visible) {
        this.#hide(popup);
      } else if (slot.covered) {
        this.#freeze(slot.id, popup);
      } else {
        popup.generation += 1;
        popup.frozen = 0;
        if (popup.hidden) {
          popup.view.setVisible(true);
          popup.hidden = false;
          this.report("thaw", slot.id);
        }
      }
    }
  }

  /** Hides `popup`, giving the keys back to omfp's page if it had them (UI-688). */
  #hide(popup: Popup): void {
    if (popup.hidden) return;
    const focused = popup.view.webContents.isFocused();
    popup.view.setVisible(false);
    popup.hidden = true;
    if (focused) this.window.webContents.focus();
  }

  /** Shows a capture of `popup` in its placeholder, then hides the view once the page shows it. */
  #freeze(id: string, popup: Popup): void {
    if (popup.frozen !== 0 || popup.hidden) return;
    popup.generation += 1;
    const generation = popup.generation;
    popup.frozen = generation;
    const hide = () => {
      if (popup.frozen === generation) this.#hide(popup);
    };
    popup.view.webContents
      .capturePage()
      .then((image) => {
        if (popup.frozen !== generation) return;
        this.report("freeze", id, generation, `data:image/jpeg;base64,${image.toJPEG(80).toString("base64")}`);
      })
      .catch(hide);
    setTimeout(hide, CAPTURE_TIMEOUT_MS);
    this.#captured.set(`${id}/${generation}`, hide);
  }

  /** A guest's new window (UI-696, UI-698): the widget's to open, a popup with opener, or in the view itself. */
  open(contents: WebContents): void {
    contents.setWindowOpenHandler((details) => {
      const guest = guests.get(contents.id);
      if (guest === undefined || !guest.setup.windows) {
        // A failed load shows in the page itself (or was superseded by a newer one).
        if (guestNavigation(details.url, this.origin)) contents.loadURL(details.url).catch(() => {});
        return { action: "deny" };
      }
      if (details.disposition === "new-window") {
        let token = "";
        setImmediate(() => token !== "" && this.report("opened", guest.id, details.url, true, token));
        return {
          action: "allow",
          // A popup gets none of its opener's preload: its page runs the widget's scripts all the same (UI-698).
          overrideBrowserWindowOptions: { webPreferences: guestPreferences() },
          createWindow: (options) => {
            // The popup's own WebContents travels in `options` (Electron's typings leave it out).
            const webContents = Reflect.get(options, "webContents") as WebContents | undefined;
            if (webContents === undefined) throw new Error("no web contents for the popup");
            token = this.#popup(guest, webContents, options.webPreferences);
            return webContents;
          },
        };
      }
      // Electron does not say whether a gesture asked for it: links and their middle clicks are taken as asked.
      this.report("opened", guest.id, details.url, true);
      return { action: "deny" };
    });
  }

  /** A right click in popup `contents` the page left alone (UI-1007), for omfp's menu. */
  menu(contents: WebContents, params: ContextMenuParams): void {
    const guest = guests.get(contents.id);
    const popup = guest === undefined ? undefined : this.#placed.get(guest.id);
    if (guest === undefined || popup === undefined) return;
    const bounds = popup.view.getBounds();
    const zoom = this.window.webContents.getZoomFactor();
    const history = contents.navigationHistory;
    this.report("menu", guest.id, {
      x: (bounds.x + params.x) / zoom,
      y: (bounds.y + params.y) / zoom,
      link: params.linkURL || undefined,
      image: params.mediaType === "image" ? params.srcURL : undefined,
      editable: params.isEditable,
      selection: params.selectionText !== "",
      canGoBack: history.canGoBack(),
      canGoForward: history.canGoForward(),
    });
  }
}

function closePopup(popup: Popup): void {
  clearTimeout(popup.timer);
  if (!popup.view.webContents.isDestroyed()) popup.view.webContents.close();
}

/** Every widget page's navigation policy, new windows and reports. */
function watchGuest(contents: WebContents, host: Host): void {
  const allowed = (event: { preventDefault(): void; url: string }) => {
    if (!guestNavigation(event.url, host.origin)) event.preventDefault();
  };
  contents.on("will-frame-navigate", allowed);
  contents.on("will-redirect", allowed);
  host.open(contents);
  contents.on("before-input-event", (event, input) => host.shortcut(contents, event, input));
  if (contents.getType() === "webview") {
    host.watchGuestFullscreen(contents);
    return;
  }
  // A popup's view reports through the main process; a `<webview>`'s element does it in the window's script.
  const report = (name: string, ...args: unknown[]) => {
    const id = guests.get(contents.id)?.id;
    if (id) host.report(name, id, ...args);
  };
  const navigated = () =>
    report(
      "navigated",
      contents.getURL(),
      contents.navigationHistory.canGoBack(),
      contents.navigationHistory.canGoForward(),
    );
  contents.on("did-navigate", navigated);
  contents.on("did-navigate-in-page", (_event, _url, main) => main && navigated());
  contents.on("did-finish-load", () => report("loaded"));
  contents.on("focus", () => report("focused", true));
  contents.on("blur", () => report("focused", false));
  contents.on("context-menu", (_event, params) => host.menu(contents, params));
}

/** Installs the IPC of the window's and the pages' scripts, and the rules of every `<webview>`. */
export function installWebViews(app: Electron.App, zoom: (window: BrowserWindow, step: Zoom) => void): void {
  // Only the window's own top-level page, on the daemon's origin, gets the bridge (DMN-182).
  const owner = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => {
    const host = hosts.get(event.sender.id);
    return host !== undefined &&
      event.senderFrame === event.sender.mainFrame &&
      event.senderFrame?.origin === host.origin
      ? host
      : undefined;
  };
  ipcMain.on("omfp:bridge", (event) => {
    const host = owner(event);
    event.returnValue = host === undefined ? null : { accent: host.accent, desktop: host.native };
  });
  ipcMain.on("omfp:media-ready", (event, ready: unknown) => {
    if (typeof ready === "boolean") owner(event)?.mediaUiReady(ready);
  });
  ipcMain.on("omfp:media-answer", (event, id: unknown, allowed: unknown, remember: unknown) => {
    if (typeof id === "string" && typeof allowed === "boolean" && typeof remember === "boolean")
      owner(event)?.answerMediaPrompt(id, { allowed, remember });
  });
  ipcMain.handle("omfp:bind", (event, id: unknown, guestId: unknown, setup: unknown) => {
    const host = owner(event);
    if (host === undefined || typeof id !== "string" || typeof guestId !== "number") return false;
    const guest = allWebContents.fromId(guestId);
    if (guest === undefined || guest.hostWebContents !== event.sender) return false;
    const given = (setup ?? {}) as Partial<Setup>;
    guests.set(guestId, {
      id,
      host,
      setup: {
        scripts: Array.isArray(given.scripts) ? given.scripts.filter((script) => typeof script === "string") : [],
        channel: given.channel === true,
        windows: given.windows === true,
      },
    });
    guest.once("destroyed", () => guests.delete(guestId));
    return true;
  });
  ipcMain.handle("omfp:adopt", (event, id: unknown, token: unknown) => {
    const host = owner(event);
    return typeof id === "string" && typeof token === "string" ? host?.adopt(id, token) : undefined;
  });
  ipcMain.on("omfp:views", (event, text: unknown) => {
    const host = owner(event);
    if (host === undefined || typeof text !== "string") return;
    try {
      host.views(JSON.parse(text) as Record<string, unknown>);
    } catch {
      // Not JSON: no state of the window's views, nothing to follow.
    }
  });
  ipcMain.on("omfp:guest-setup", (event) => {
    const guest = guests.get(event.sender.id);
    // A `<webview>` posts straight to its embedder's page; a popup's view through here.
    const transport = event.sender.getType() === "webview" ? "host" : "main";
    event.returnValue = guest === undefined ? null : { ...guest.setup, transport };
  });
  ipcMain.on("omfp:post", (event, text: unknown) => {
    const guest = guests.get(event.sender.id);
    if (guest === undefined || typeof text !== "string" || text.length > MAX_MESSAGE) return;
    if (guest.id !== "") {
      guest.host.report("message", guest.id, text);
      return;
    }
    const held = guest.held;
    if (held !== undefined && held.reduce((size, post) => size + post.length, text.length) <= MAX_HELD) held.push(text);
  });
  ipcMain.on("omfp:open-external", (event, url: unknown) => {
    const host = hosts.get(event.sender.id);
    if (host === undefined || typeof url !== "string" || event.senderFrame !== event.sender.mainFrame) return;
    if (navigation(url, host.origin) === "external") openExternal(url);
  });
  // Use Chromium's native editing commands; DOM execCommand cannot reliably reach the system clipboard (UI-1006).
  ipcMain.handle("omfp:edit", (event, action: unknown) => {
    const { sender, senderFrame } = event;
    const host = hosts.get(sender.id);
    if (host === undefined || senderFrame !== sender.mainFrame || senderFrame?.origin !== host.origin) return false;
    const allowed = host.desktop.pagePermissions;
    if (action === "paste" && allowed.includes("clipboard-read")) sender.paste();
    else if (action === "copy" && allowed.includes("clipboard-sanitized-write")) sender.copy();
    else if (action === "cut" && allowed.includes("clipboard-sanitized-write")) sender.cut();
    else return false;
    return true;
  });
  ipcMain.on("omfp:zoom", (event, step: unknown) => {
    const host = hosts.get(event.sender.id);
    if (host !== undefined && (step === "in" || step === "out" || step === "reset")) zoom(host.window, step);
  });
  app.on("web-contents-created", (_event, contents) => {
    // Widgets run in the window's page: a `<webview>` they make themselves gets the same locked-down preferences.
    contents.on("will-attach-webview", (event, preferences, params) => {
      if (!hosts.has(contents.id)) {
        event.preventDefault();
        return;
      }
      // Electron made the guest's preferences from its attributes; they are replaced whole, its session included.
      for (const key of Object.keys(preferences)) Reflect.deleteProperty(preferences, key);
      Object.assign(preferences, guestPreferences(), {
        partition: GUEST_PARTITION,
        // Electron mirrors HTML fullscreen to the embedder. Let only the embedder resize the native window:
        // on macOS, a second enter can queue behind AppKit's async enter, then strand a queued exit behind
        // that no-op. The guest still gets element fullscreen and the usual enter/leave events.
        disableHtmlFullscreenWindowResize: true,
      });
      params.allowpopups = "true";
    });
    contents.on("did-attach-webview", (_event, guest) => {
      const host = hosts.get(contents.id);
      if (host !== undefined) watchGuest(guest, host);
    });
  });
}

/** Zooms `window` by `step` (UI-283). */
export function zoomWindow(window: BrowserWindow, step: Zoom): void {
  const contents = window.webContents;
  contents.setZoomFactor(zoomed(contents.getZoomFactor(), step));
}

/** The widget pages of the windows on the daemon of `origin`, for that daemon's DevTools relay. */
export function pagesOf(origin: string): WebContents[] {
  return [...hosts.values()].filter((host) => host.origin === origin).flatMap((host) => host.pages());
}

/** The window whose own page `contents` is (the daemon's page, DMN-182); `undefined` for anything else. */
export function pageHost(contents: WebContents): Host | undefined {
  return hosts.get(contents.id);
}

/** The window showing widget page `contents` (a `<webview>` or a popup's view); `undefined` for anything else. */
export function guestHost(contents: WebContents): Host | undefined {
  return guests.get(contents.id)?.host;
}
