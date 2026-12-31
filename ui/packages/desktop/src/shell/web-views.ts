/**
 * The main process's side of the widgets' web pages (UI-682..UI-698, UI-1720..UI-1725; the window's script is
 * `window-preload.cjs`, the pages' `guest-preload.cjs`). A `<webview>` per `WebView` placeholder, composited into
 * omfp's page; each is bound to its placeholder (its scripts, channel and new windows, UI-687, UI-696) before it loads
 * the widget's page, and only ever shows web pages off the daemon.
 *
 * Native views: a page's `window.open` with window features (a sign-in popup), in a view whose widget opens new windows
 * itself, gets a native view of its own (UI-698): the popup keeps its `window.opener` and the opener a live handle on
 * it; it waits hidden under a token the widget gets with `onOpenWindow` until a placeholder of any window of the same
 * daemon with that `data-popup` adopts it, or `ui.desktop.popupWait` passed (UI-1100). A placeholder with an
 * `instanceKey` (UI-1720) gets the native view kept under that key for its daemon instead: one page for every window,
 * made by the first placeholder, attached to each placeholder with the key and shown by one of them at a time, its
 * owner (UI-1721), the visible one of the focused window. Moving a view between windows reparents it: its page goes
 * on. The other placeholders show a live mirror of the page (Chromium's tab capture) over a still capture
 * (UI-1722). Its page's navigations and loads reach every placeholder, its messages, new windows, focus, menu and
 * shortcuts the owner's only (UI-1723). Once no placeholder has it, it waits muted for `ui.desktop.popupWait`, then
 * closes (UI-1724).
 *
 * Native views are always on top of the page, so while omfp's UI covers one it hides behind a live mirror of itself
 * (S-16). Native shortcuts (UI-1611) go from the guest's keyboard input to the owning placeholder, never through the
 * guest's script channel.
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
/** How long a covered view waits for the page to show its capture before it hides anyway. */
const CAPTURE_TIMEOUT_MS = 250;
/** How long a native page leaving fullscreen may take before omfp goes on without its word. */
const FULLSCREEN_EXIT_MS = 2_000;
/** How long a page that did not leave fullscreen when asked may take before it is closed rather than moved. */
const FULLSCREEN_STUCK_MS = 10_000;
/** How recent a window's own fullscreen exit counts as the one a page just made. */
const FULLSCREEN_SETTLED_MS = 500;
/** The longest wait before a window tries again a mirror that failed or ended (UI-1722), a second more each time. */
const MIRROR_RETRY_MAX_MS = 10_000;
const MAX_MESSAGE = 1 << 20;
/** The longest `instanceKey` (UI-1720) in UTF-8 bytes, as documented. */
const MAX_KEY = 16_384;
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
/** How much a page may post while no placeholder takes its messages; later posts are dropped. */
const MAX_HELD = 4 * MAX_MESSAGE;
/** How many posts it may hold. */
const MAX_HELD_POSTS = 1_000;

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

/** A setup as a placeholder gives it, its unknown parts dropped. */
function readSetup(text: unknown): Setup {
  let given: Partial<Setup> = {};
  if (typeof text === "string") {
    try {
      given = (JSON.parse(text) ?? {}) as Partial<Setup>;
    } catch {
      given = {};
    }
  } else if (typeof text === "object" && text !== null) {
    given = text as Partial<Setup>;
  }
  return {
    scripts: Array.isArray(given.scripts) ? given.scripts.filter((script) => typeof script === "string") : [],
    channel: given.channel === true,
    windows: given.windows === true,
  };
}

/**
 * A widget page: the placeholder it reports to and what it was set up with. A native view's is its owner's, `id` empty
 * while none takes its messages, which it then holds for the next one (UI-698, UI-1724).
 */
interface Guest {
  id: string;
  setup: Setup;
  host: Host;
  held?: string[];
  /** The setup its next document takes, once a reload for it starts one (UI-1723). */
  next?: Setup;
  /** The size of what it holds. */
  heldSize?: number;
  /** Its native view; none for a `<webview>`. */
  native?: Native;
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

/** A placeholder a native view is attached to. */
interface Attachment {
  host: Host;
  id: string;
  /** Its placeholder's setup, as text to compare. */
  setup: string;
  /** Its slot as last reported. */
  slot: Slot | undefined;
  /** A capture or mirror of the page shows in its placeholder. */
  mirrored: boolean;
  /** Its mirror's attempts since one last ran, and the next one if it waits. */
  retries: number;
  retry?: NodeJS.Timeout | undefined;
  /** A URL its widget asked for while the page was on its way to it (UI-1723). */
  pendingLoad?: string | undefined;
}

/** A native view: a page's popup (UI-698), or a page kept under a key (UI-1720). */
interface Native {
  view: WebContentsView;
  /** The daemon of its windows. */
  origin: string;
  /** Its key (UI-1720); none for a popup no keyed placeholder adopted, which closes with its placeholder. */
  key: string | undefined;
  /** Whether its setup follows its owner's placeholder (a kept page made here); a popup runs its opener's. */
  ownSetup: boolean;
  attachments: Attachment[];
  /** The placeholder showing it: its view is a child of that window. */
  owner: Attachment | undefined;
  /** A popup's wait for its placeholder, or a kept page's once none has it. */
  timer: NodeJS.Timeout | undefined;
  /** The generation whose capture hides the owner's view while it is covered; 0 when it is not. */
  frozen: number;
  generation: number;
  hidden: boolean;
  fullscreen: boolean;
  /** This HTML entry is waiting for its own AppKit transition (UI-1725). */
  entering?: symbol | undefined;
  /** Muted by omfp while no placeholder has it. */
  muted: boolean;
  /** Its page's finds in flight: Electron's request id → who awaits it. */
  finds: Map<number, { attachment: Attachment; key: number }>;
  /** A popup's opener page: a waiting popup closes with the window its opener is in. */
  opener?: number;
  /** It waits for its page to leave fullscreen before it moves or goes (UI-1725): no owner change meanwhile. */
  moving: boolean;
  /** A fullscreen exit the page or its window did not confirm yet (UI-1725). */
  unconfirmed?: { guest: boolean; window: boolean; host?: Host; waiting: (() => void)[] } | undefined;
  /** Its page leaving fullscreen, once asked: `false` if it did not in time. */
  exiting?: Promise<boolean> | undefined;
  /** The window it last left, whose settings it waits by if no placeholder takes it once it may move again. */
  left?: Host | undefined;
  /** Its page was granted the camera or microphone: it closes rather than wait unseen (UI-1724). */
  capturing?: boolean;
  /** A page made here for a key (not a popup): it gets a `<webview>`'s permissions, fullscreen included (UI-1725). */
  fills?: boolean;
  /** omfp reloads it for a new setup: the page's `beforeunload` cannot keep the old one (UI-1723). */
  forceUnload?: boolean;
  /** Being closed: no placeholder takes it any more (UI-1724). */
  closing?: boolean;
  /** The placeholder it is on its way to while its last owner leaves fullscreen (UI-1723). */
  claimant?: Attachment | undefined;
  /** Who follows its owner (a media prompt for it): told when its owner changes or goes. */
  ownerWatchers?: Set<() => void>;
  /** The window its page just left fullscreen in, which it had taken there: Electron's word, which a crash may beat. */
  tookWindow?: { host: Host } | undefined;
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
/** When each widget page last got a user's input that activates it (a click, a key, a tap), as Chromium counts it. */
const activations = new Map<number, number>();
// One per gesture: a press of a button or a key, the end of a touch (not its release, its character, its tap too).
const ACTIVATING = new Set(["mouseDown", "rawKeyDown", "touchEnd"]);
/** How long a user's input lets a page open a window, as Chromium's transient activation. */
const ACTIVATION_MS = 5_000;

/** Whether page `contents` had a user's input just before, which opening this window uses up (UI-696). */
function gestured(contents: WebContents): boolean {
  const at = activations.get(contents.id);
  if (at === undefined || performance.now() - at > ACTIVATION_MS) return false;
  activations.delete(contents.id);
  return true;
}
const hosts = new Map<number, Host>();
/** Popups waiting for a placeholder, by token, whichever window of their daemon takes them. */
const waiting = new Map<string, Native>();
/** Kept pages by daemon and key (UI-1720). */
const kept = new Map<string, Native>();
const keptName = (origin: string, key: string) => `${origin}\n${key}`;
/** How long a mirror's source may wait for the window's capture request (Chromium's own ids expire sooner). */
const MIRROR_GRANT_MS = 5_000;
/** The mirrors of native views omfp asked for, by page: their deadlines, each granting one capture (UI-1722). */
const mirrorGrants = new Map<number, { deadline: number }[]>();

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
  /** When the window last finished leaving fullscreen (UI-1725). */
  leftFullscreenAt = 0;
  /** The native completion events, since the macOS style mask can change before the transition finishes. */
  #nativeFullscreen: boolean;
  /** When the window last took the focus (UI-1721): the next owner of a page whose owner goes. */
  focusedAt = 0;
  /** Whether the window has the focus, as its last focus or blur said (UI-1721). */
  focused = false;

  #mediaUiReady = false;
  #media: { id: string; allowAfter: number; finish: (answer?: MediaAnswer) => void } | undefined;

  /** The native views attached to its placeholders, by placeholder. */
  readonly placed = new Map<string, Native>();
  readonly #captured = new Map<string, () => void>();
  readonly #shortcuts = new Map<string, ShortcutRegistration>();
  /** The guest that took the window from windowed mode into HTML fullscreen (UI-1613, UI-1725). */
  #fullscreenGuest: number | undefined;

  constructor(window: BrowserWindow, origin: string, accent: string | undefined, native: DesktopWindow) {
    this.window = window;
    this.origin = origin;
    this.accent = accent;
    this.#native = native;
    const contents = window.webContents;
    const id = contents.id;
    hosts.set(id, this);
    if (window.isFocused()) {
      this.focused = true;
      this.focusedAt = performance.now();
    }
    // A new document of the window (a reload, `:app`, the page back after a crash) has none of the placeholders its
    // native views were attached to: its popups close, its kept pages go to another window or wait for one.
    const reset = () => {
      this.mediaUiReady(false);
      // Its native pages first: one that took the window into fullscreen gives it back before it moves (UI-1725).
      this.#detachAll();
      this.#restoreGuestFullscreen();
      this.#closeWaiting();
    };
    contents.on("did-navigate", reset);
    // A reload that failed shows an error page in place of the old document all the same (not a cancelled one).
    contents.on("did-fail-load", (_event, code, _text, _url, main) => {
      if (main && code !== -3) reset();
    });
    contents.on("render-process-gone", reset);
    window.on("blur", () => {
      this.focused = false;
      this.#media?.finish();
    });
    window.on("focus", () => {
      this.focused = true;
      this.focusedAt = performance.now();
      for (const native of new Set(this.placed.values())) claim(native);
    });
    // Once the window is gone for good (a close can still be cancelled before): its kept pages go to another window or
    // wait, their views outliving the window's.
    window.on("closed", () => this.#detachAll());
    contents.on("enter-html-full-screen", () => this.#media?.finish());
    this.#nativeFullscreen = window.isFullScreen();
    window.on("enter-full-screen", () => {
      this.#nativeFullscreen = true;
    });
    window.on("leave-full-screen", () => {
      this.#nativeFullscreen = false;
      this.leftFullscreenAt = performance.now();
      this.#fullscreenGuest = undefined;
    });
    contents.once("destroyed", () => {
      this.mediaUiReady(false);
      hosts.delete(id);
      this.#detachAll();
      this.#closeWaiting();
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
      // A native page in fullscreen covers the window, the modal with it: it leaves fullscreen first.
      const natives = [...new Set(this.placed.values())].filter((native) => native.owner?.host === this);
      // A composited fullscreen guest is in Chromium's top layer, above any ordinary app dialog.
      void Promise.all(natives.map((native) => leaveFullscreen(native, this)))
        .then((left) => {
          // A page still in fullscreen would hide the modal: no prompt then (UI-1708).
          if (left.includes(false) || natives.some((native) => native.fullscreen)) throw new Error("fullscreen");
          return contents.executeJavaScript(
            "document.fullscreenElement ? document.exitFullscreen() : undefined",
            false,
          );
        })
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
    // A native page's entry comes later, out of the callback (UI-1725): it took the window all the same.
    if (this.#fullscreenGuest !== undefined || contents.getType() === "webview") return;
    const late = () => {
      clearTimeout(timer);
      if (this.#fullscreenGuest === undefined) this.#fullscreenGuest = id;
    };
    const timer = setTimeout(() => contents.removeListener("enter-html-full-screen", late), FULLSCREEN_EXIT_MS);
    contents.once("enter-html-full-screen", late);
  }

  /** Electron normally exits native fullscreen for a guest, but not when the fullscreen contents disappear. */
  #restoreGuestFullscreen(id = this.#fullscreenGuest): void {
    if (id === undefined || this.#fullscreenGuest !== id) return;
    this.#fullscreenGuest = undefined;
    if (!this.window.isDestroyed()) this.window.setFullScreen(false);
  }

  /** Only a new AppKit space needs an asynchronous entry before the page can leave. */
  waitsForNativeEntry(): boolean {
    return process.platform === "darwin" && !this.#nativeFullscreen && !this.window.isSimpleFullScreen();
  }

  /** Whether guest `id` took the window into fullscreen (UI-1613, UI-1725). */
  tookFullscreen(id: number): boolean {
    return this.#fullscreenGuest === id;
  }

  /** Guest `id` left fullscreen, or leaves this window (a native view moving away or going, UI-1725). */
  leftFullscreen(id: number, restore: boolean): void {
    if (restore) this.#restoreGuestFullscreen(id);
    else if (this.#fullscreenGuest === id) this.#fullscreenGuest = undefined;
  }

  watchGuestFullscreen(contents: WebContents): void {
    const id = contents.id;
    contents.on("leave-html-full-screen", () => this.leftFullscreen(id, false));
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

  /** Every placeholder of the window lets go of its native view: popups close, kept pages move or wait. */
  #detachAll(): void {
    const placed = [...this.placed];
    this.#captured.clear();
    this.#shortcuts.clear();
    for (const [id, native] of placed) detach(native, this, id);
  }

  /** The popups its pages opened that no placeholder took yet: their openers' document is gone. */
  #closeWaiting(): void {
    for (const [token, popup] of waiting) {
      const opener = popup.opener === undefined ? undefined : guests.get(popup.opener);
      // A kept opener outlives this window's document (UI-1724): its popup waits on.
      if (opener?.native?.key !== undefined) continue;
      if (opener !== undefined && opener.host !== this) continue;
      if (opener === undefined && guests.get(popup.view.webContents.id)?.host !== this) continue;
      waiting.delete(token);
      closeNative(popup);
    }
  }

  /** Calls the window's script: `__omfpWebViews[name](...args)`. */
  report(name: string, ...args: unknown[]): void {
    if (this.window.isDestroyed() || this.window.webContents.isDestroyed()) return;
    const call = `window.__omfpWebViews?.${name}(${args.map((arg) => JSON.stringify(arg) ?? "null").join(",")})`;
    // Best effort: a window whose page is gone or reloading has nobody to tell.
    this.window.webContents.executeJavaScript(call, false).catch(() => {});
  }

  /** The widget pages of this window: every bound `<webview>` and the native views it shows. */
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
  popup(opener: Guest, contents: WebContents, preferences: WebPreferences | undefined): string {
    const token = randomBytes(12).toString("hex");
    const view = new WebContentsView({
      webContents: contents,
      ...(preferences === undefined ? {} : { webPreferences: preferences }),
    });
    const native = makeNative(view, this.origin, undefined, false);
    const openerId = [...guests].find(([, guest]) => guest === opener)?.[0];
    if (openerId !== undefined) native.opener = openerId;
    // Its page runs its opener's scripts; it posts through its opener's channel, to the placeholder adopting it (what
    // it posts before is held for that one).
    guests.set(contents.id, { id: "", setup: opener.setup, host: this, held: [], native });
    native.timer = setTimeout(() => {
      waiting.delete(token);
      closeNative(native);
    }, this.desktop.popupWaitMs);
    waiting.set(token, native);
    contents.on("destroyed", () => waiting.delete(token));
    watchNative(native);
    return token;
  }

  /** Placeholder `id` adopts the popup waiting under `token` (UI-698). */
  adopt(id: string, token: string): number | undefined {
    const native = waiting.get(token);
    if (native === undefined || native.origin !== this.origin) return undefined;
    waiting.delete(token);
    attach(native, this, id, "");
    return native.view.webContents.id;
  }

  /**
   * Placeholder `id` takes the page kept under `key` (UI-1720): the one there is, else the popup waiting under `popup`,
   * which goes under the key, else a new page loading `url`. `"closed"`: no popup waits under `popup` and `url` is
   * `about:blank`, so there is nothing to show.
   */
  keep(id: string, key: string, setup: string, url: string, popup: string | undefined): number | "closed" {
    const name = keptName(this.origin, key);
    let native = kept.get(name);
    if (native === undefined && popup !== undefined) {
      const adopted = waiting.get(popup);
      if (adopted !== undefined && adopted.origin === this.origin) {
        waiting.delete(popup);
        native = adopted;
        native.key = key;
        // The document it shows or loads now runs its opener's setup (UI-698), however late it loads; any document
        // it starts loading from now on, its owner's (UI-1723): its preload reads it at that document's start.
        const contents = native.view.webContents;
        const ownSetup = () => {
          const guest = guests.get(contents.id);
          if (guest === undefined || contents.isDestroyed()) return;
          adopted.ownSetup = true;
          guest.setup = readSetup(adopted.owner?.setup ?? setup);
        };
        const started = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
          if (!event.isMainFrame || event.isSameDocument) return;
          contents.removeListener("did-start-navigation", started);
          const before = guests.get(contents.id)?.setup;
          ownSetup();
          // A navigation that never commits (aborted, a 204) leaves the document as it was, its setup with it.
          // (Electron reports no failure for a cancelled one: its loading stopping without a commit says it.)
          const settle = () => {
            contents.removeListener("did-navigate", committed);
            contents.removeListener("did-stop-loading", stopped);
          };
          const committed = () => settle();
          const stopped = () => {
            settle();
            const guest = guests.get(contents.id);
            if (guest === undefined || before === undefined || contents.isDestroyed()) return;
            guest.setup = before;
            adopted.ownSetup = false;
            contents.on("did-start-navigation", started);
          };
          contents.once("did-navigate", committed);
          contents.once("did-stop-loading", stopped);
        };
        contents.on("did-start-navigation", started);
        kept.set(name, native);
      } else if (url === "about:blank") return "closed";
    }
    if (native === undefined) {
      const view = new WebContentsView({ webPreferences: { ...guestPreferences(), partition: GUEST_PARTITION } });
      native = makeNative(view, this.origin, key, true);
      native.fills = true;
      kept.set(name, native);
      const contents = view.webContents;
      guests.set(contents.id, { id: "", setup: readSetup(setup), host: this, held: [], native });
      watchNative(native);
      // A failed load shows in the page itself (or was superseded by a newer one).
      if (guestNavigation(url, this.origin)) contents.loadURL(url).catch(() => {});
    }
    attach(native, this, id, setup);
    return native.view.webContents.id;
  }

  /** The latest visible shortcut owners, reported by the authenticated window preload. */
  #registerShortcuts(registrations: unknown[]): void {
    this.#shortcuts.clear();
    for (const item of registrations) {
      if (typeof item !== "object" || item === null) continue;
      const { id, guestId, setup } = item as Record<string, unknown>;
      if (typeof id !== "string" || typeof guestId !== "number" || typeof setup !== "string") continue;
      const guest = guests.get(guestId);
      if (guest === undefined || id === "") continue;
      // A kept page's registrations stay with each of its placeholders here, whichever window shows it now: the one
      // that takes it uses its own at once (UI-1611, UI-1723). Dispatch checks the owner.
      const mine =
        guest.native === undefined
          ? guest.host === this && guest.id === id
          : attachmentOf(guest.native, this, id) !== undefined;
      if (!mine) continue;
      const keys = shortcutKeys(setup);
      if (keys.length > 0) this.#shortcuts.set(`${guestId}/${id}`, { id, setup, keys });
    }
  }

  /** Consume only a registered keydown from the focused guest. Dispatch to its owner, not to the app's keymap. */
  shortcut(contents: WebContents, event: Electron.Event, input: Electron.Input): void {
    if (input.type !== "keyDown" || input.isComposing) return;
    const guest = guests.get(contents.id);
    const registration = guest === undefined ? undefined : this.#shortcuts.get(`${contents.id}/${guest.id}`);
    if (registration === undefined || guest?.host !== this || guest.id !== registration.id) return;
    if (!this.window.isFocused() || !this.window.isVisible() || !contents.isFocused()) return;
    if (contents.getType() !== "webview") {
      const native = this.placed.get(guest.id);
      if (native?.view.webContents !== contents || native.hidden || native.frozen !== 0) return;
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

  /** Registers what hides the owner's view of `id` once its page shows the capture of `generation`. */
  captured(id: string, generation: number, hide: () => void): void {
    this.#captured.set(`${id}/${generation}`, hide);
  }

  /** Forgets what `captured` registered, once it ran or is moot. */
  uncaptured(id: string, generation: number): void {
    this.#captured.delete(`${id}/${generation}`);
  }

  /**
   * What the window's script posts about the native views: their slots, a capture on screen, a command, a new setup,
   * a disposal.
   */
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
    if (typeof message.closeKey === "string") {
      // The widget closes its kept page for every window (UI-1724), by its key: its placeholder may be gone already.
      // A placeholder that had a page names it: a late close of an older page spares the one under the key now.
      const native = kept.get(keptName(this.origin, message.closeKey));
      const named = typeof message.guestId === "number" ? message.guestId : undefined;
      if (native !== undefined && (named === undefined || native.view.webContents.id === named)) closeNative(native);
      // A popup its placeholder was to take, still waiting: it goes too, its opener sees it closed (UI-698).
      const token = typeof message.popup === "string" ? message.popup : undefined;
      const popup = token === undefined || native !== undefined ? undefined : waiting.get(token);
      if (popup !== undefined && popup.origin === this.origin) {
        waiting.delete(token as string);
        closeNative(popup);
      }
      return;
    }
    if (typeof message.mirrorSettled === "string") {
      const native = this.placed.get(message.mirrorSettled);
      const attachment = native === undefined ? undefined : attachmentOf(native, this, message.mirrorSettled);
      if (native === undefined || attachment === undefined) return;
      // A capture that never asked leaves its grant unused; one that asked used it up.
      if (message.used !== true) mirrorSettled(native.view.webContents);
      if (message.failed === true) retryMirror(native, attachment);
      return;
    }
    if (typeof message.mirrorLive === "string") {
      // Its mirror shows frames: a later failure starts its tries afresh.
      const native = this.placed.get(message.mirrorLive);
      const attachment = native === undefined ? undefined : attachmentOf(native, this, message.mirrorLive);
      if (attachment !== undefined) attachment.retries = 0;
      return;
    }
    const id = typeof message.id === "string" ? message.id : undefined;
    const native = id === undefined ? undefined : this.placed.get(id);
    const attachment = native === undefined || id === undefined ? undefined : attachmentOf(native, this, id);
    if (native === undefined || attachment === undefined) return;
    const owner = native.owner === attachment;
    if (message.dispose === true) {
      // Its placeholder went (UI-698, UI-1724): a popup closes, its opener sees it `closed`; a kept page stays.
      detach(native, this, attachment.id);
      return;
    }
    const contents = native.view.webContents;
    if (typeof message.setup === "string") {
      // A kept page's new setup: its owner's reloads the page with it (UI-1723).
      attachment.setup = message.setup;
      if (owner) applySetup(native, attachment);
      return;
    }
    if (typeof message.load === "string") {
      // Its widget's new URL (a web page off the daemon, UI-671), unless its page is there already; only its owner's
      // counts for a kept page (UI-1723): another window's may lag behind where the page went.
      // One that is about to take it (its last owner still leaving fullscreen) loads it once it does.
      if (!owner && native.moving && native.claimant === attachment) attachment.pendingLoad = message.load;
      if (owner && message.load !== contents.getURL() && guestNavigation(message.load, this.origin)) {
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
      native.finds.set(contents.findInPage(find.text, options), { attachment, key });
      return;
    }
    if (key !== undefined && typeof message.css === "string") {
      const answer = () => this.report("answered", attachment.id, key, null);
      contents.insertCSS(message.css).then(answer, answer);
      return;
    }
    if (message.stopFind === true) {
      contents.stopFindInPage("clearSelection");
      // Chromium need not answer the finds it stopped.
      for (const [request, asked] of native.finds) {
        native.finds.delete(request);
        asked.attachment.host.report("answered", asked.attachment.id, asked.key, null);
      }
      return;
    }
    if (message.command === "back") contents.navigationHistory.goBack();
    else if (message.command === "forward") contents.navigationHistory.goForward();
    else if (message.command === "reload") contents.reload();
    else if (message.command === "focus" && owner && !native.hidden) contents.focus();
    else if (message.command === "blur" && owner && contents.isFocused()) this.window.webContents.focus();
    else if (typeof message.post === "string" && message.post.length <= MAX_MESSAGE)
      contents.send("omfp:deliver", message.post);
    else if (message.edit === "cut") contents.cut();
    else if (message.edit === "copy") contents.copy();
    else if (message.edit === "paste") contents.paste();
    else if (message.edit === "selectAll") contents.selectAll();
  }

  #place(slots: Slot[]): void {
    const touched = new Set<Native>();
    for (const slot of slots) {
      const native = this.placed.get(slot.id);
      const attachment = native === undefined ? undefined : attachmentOf(native, this, slot.id);
      if (native === undefined || attachment === undefined) continue;
      attachment.slot = slot;
      touched.add(native);
    }
    for (const native of touched) {
      claim(native);
      for (const attachment of native.attachments) {
        if (attachment.host === this) show(native, attachment);
      }
    }
  }

  /** A guest's new window (UI-696, UI-698): the widget's to open, a popup with opener, or in the view itself. */
  open(contents: WebContents, guest: Guest, details: Electron.HandlerDetails): Electron.WindowOpenHandlerResponse {
    // Electron does not say whether a user's gesture asked for it: the page's own recent input does (UI-696). The
    // input of a cross-origin frame does not show here: its request (its referrer of another origin) is taken as asked.
    const frame = URL.parse(details.referrer.url)?.origin;
    const top = URL.parse(contents.getURL())?.origin;
    const fromFrame = frame !== undefined && frame !== "null" && top !== undefined && frame !== top;
    const gesture = gestured(contents) || fromFrame;
    if (details.disposition === "new-window" && gesture) {
      let token = "";
      setImmediate(() => {
        const now = guests.get(contents.id);
        if (token !== "" && now?.id) now.host.report("opened", now.id, details.url, true, token);
      });
      return {
        action: "allow",
        // A popup gets none of its opener's preload: its page runs the widget's scripts all the same (UI-698).
        overrideBrowserWindowOptions: { webPreferences: guestPreferences() },
        createWindow: (options) => {
          // The popup's own WebContents travels in `options` (Electron's typings leave it out).
          const webContents = Reflect.get(options, "webContents") as WebContents | undefined;
          if (webContents === undefined) throw new Error("no web contents for the popup");
          token = this.popup(guest, webContents, options.webPreferences);
          return webContents;
        },
      };
    }
    // A link, or a script's window without a user's gesture (no popup then: UI-698): the widget's to open.
    if (guest.id) this.report("opened", guest.id, details.url, gesture);
    return { action: "deny" };
  }

  /** A right click in native view `contents` the page left alone (UI-1007), for omfp's menu. */
  menu(contents: WebContents, params: ContextMenuParams): void {
    const guest = guests.get(contents.id);
    const native = guest === undefined ? undefined : this.placed.get(guest.id);
    if (guest === undefined || native === undefined) return;
    const bounds = native.view.getBounds();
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

function makeNative(view: WebContentsView, origin: string, key: string | undefined, ownSetup: boolean): Native {
  view.setVisible(false);
  return {
    view,
    origin,
    key,
    ownSetup,
    attachments: [],
    owner: undefined,
    timer: undefined,
    frozen: 0,
    generation: 0,
    hidden: true,
    fullscreen: false,
    muted: false,
    finds: new Map(),
    moving: false,
  };
}

function attachmentOf(native: Native, host: Host, id: string): Attachment | undefined {
  return native.attachments.find((attachment) => attachment.host === host && attachment.id === id);
}

const alive = (host: Host) => !host.window.isDestroyed() && !host.window.webContents.isDestroyed();

/** Placeholder `id` of `host` gets `native`; the first one shows it. */
function attach(native: Native, host: Host, id: string, setup: string): void {
  const attachment: Attachment = { host, id, setup, slot: undefined, mirrored: false, retries: 0 };
  native.attachments.push(attachment);
  host.placed.set(id, native);
  clearTimeout(native.timer);
  native.timer = undefined;
  const contents = native.view.webContents;
  if (native.muted) {
    native.muted = false;
    contents.setAudioMuted(false);
  }
  if (native.owner === undefined) own(native, attachment);
  // Where its page is already, and that it loaded, unless it has not committed one yet or still loads: its own
  // navigation and load report those then.
  const history = contents.navigationHistory;
  if (contents.getURL() !== "") {
    host.report("navigated", id, contents.getURL(), history.canGoBack(), history.canGoForward());
    if (!contents.isLoading()) host.report("loaded", id);
  }
}

/** Placeholder `id` of `host` lets go of `native`: a popup closes; a kept page goes to another or waits (UI-1724). */
function detach(native: Native, host: Host, id: string): void {
  const at = native.attachments.findIndex((attachment) => attachment.host === host && attachment.id === id);
  if (at < 0) return;
  const [gone] = native.attachments.splice(at, 1);
  if (host.placed.get(id) === native) host.placed.delete(id);
  if (gone === undefined) return;
  // A capture still on its way for it must not reach the placeholder (which may take another page under its id).
  gone.mirrored = false;
  clearTimeout(gone.retry);
  for (const [request, asked] of native.finds) if (asked.attachment === gone) native.finds.delete(request);
  // The last placeholder gone: silent at once (or closed, if it captures), its wait starting now (UI-1724), whatever
  // its view still waits for.
  if (native.key !== undefined && native.attachments.length === 0) {
    if (!silence(native)) return;
    native.timer ??= setTimeout(() => closeNative(native), host.desktop.popupWaitMs);
  }
  if (native.owner !== gone) return;
  const contents = native.view.webContents;
  if ((native.fullscreen || native.exiting !== undefined || native.unconfirmed !== undefined) && !native.moving) {
    // Out of fullscreen in its window first (UI-1725), then it lets go.
    native.moving = true;
    native.left = host;
    native.claimant = successor(native);
    void leaveFullscreen(native, host).then((left) => {
      if (contents.isDestroyed()) return;
      if (!left) {
        stuck(native, host, () => {
          if (native.owner === gone) release(native, gone, host);
          else if (native.owner === undefined) rehome(native, native.left ?? host);
        });
        return;
      }
      native.moving = false;
      native.claimant = undefined;
      if (native.owner === gone) release(native, gone, host);
      else if (native.owner === undefined) rehome(native, native.left ?? host);
    });
    return;
  }
  release(native, gone, host);
}

/** `gone`, the owner of `native`, let go of it: a popup closes; a kept page goes to another or waits (UI-1724). */
function release(native: Native, gone: Attachment, host: Host): void {
  if (native.owner !== gone) return;
  const contents = native.view.webContents;
  if (!contents.isDestroyed() && contents.isFocused() && alive(host)) host.window.webContents.focus();
  ownerChanged(native);
  native.owner = undefined;
  native.view.setVisible(false);
  native.hidden = true;
  if (!host.window.isDestroyed()) host.window.contentView.removeChildView(native.view);
  if (native.key === undefined) {
    closeNative(native);
    return;
  }
  rehome(native, host);
}

/** `native`, which no placeholder shows, goes to the next one, else waits for one by `host`'s settings (UI-1724). */
function rehome(native: Native, host: Host): void {
  const contents = native.view.webContents;
  if (contents.isDestroyed() || native.owner !== undefined) return;
  if (native.moving) {
    // Settled once its page left fullscreen.
    native.left = host;
    return;
  }
  if (native.unconfirmed !== undefined) {
    // Its fullscreen exit not confirmed: it goes nowhere until it is (UI-1725).
    stuck(native, host, () => rehome(native, host));
    return;
  }
  const next = successor(native);
  if (next !== undefined) {
    own(native, next);
    return;
  }
  // No placeholder has it: its messages wait, its sound stops, and it closes unless one takes it in time.
  const guest = guests.get(contents.id);
  if (guest !== undefined) {
    guest.id = "";
    guest.held = [];
    guest.heldSize = 0;
  }
  if (!silence(native)) return;
  native.timer ??= setTimeout(() => closeNative(native), host.desktop.popupWaitMs);
}

/** The next owner of a page whose owner went (UI-1721): the focused window's visible one, else the latest focused. */
function successor(native: Native): Attachment | undefined {
  const live = native.attachments.filter((attachment) => alive(attachment.host));
  const focused = live.find((attachment) => attachment.host.focused && attachment.slot?.visible);
  if (focused !== undefined) return focused;
  const rank = (attachment: Attachment) => (attachment.slot?.visible ? 1e15 : 0) + attachment.host.focusedAt;
  return live.sort((a, b) => rank(b) - rank(a))[0];
}

/** Hands `native` to the visible placeholder of the focused window, when its owner is not one (UI-1721). */
/**
 * A page asked to leave fullscreen that did not, and has no placeholder of its own any more: it lets go of its view
 * but goes nowhere until its page leaves (`then`), so that no window gets a page still in fullscreen (UI-1725); one
 * that never does closes (every WebView with its key gets onClose).
 */
function stuck(native: Native, host: Host, then: () => void): void {
  const contents = native.view.webContents;
  native.moving = true;
  native.view.setVisible(false);
  native.hidden = true;
  if (!host.window.isDestroyed()) host.window.contentView.removeChildView(native.view);
  const timer = setTimeout(() => closeNative(native), FULLSCREEN_STUCK_MS);
  contents.once("destroyed", () => clearTimeout(timer));
  whenConfirmed(native, () => {
    clearTimeout(timer);
    native.fullscreen = false;
    native.moving = false;
    native.claimant = undefined;
    for (const attachment of native.attachments) attachment.pendingLoad = undefined;
    if (!contents.isDestroyed()) then();
  });
}

/** The visible placeholders of `native` in the focused window. */
function focusedCandidates(native: Native): Attachment[] {
  return native.attachments.filter(
    (attachment) => attachment.slot?.visible && alive(attachment.host) && attachment.host.focused,
  );
}

function claim(native: Native): void {
  const candidates = focusedCandidates(native);
  if (native.moving) {
    // On its way while a fullscreen exit ends: the focused window's placeholder is the one it goes to, and the one
    // whose URL counts meanwhile (UI-1723).
    const next = candidates.find((attachment) => !attachment.slot?.covered) ?? candidates[0];
    if (next !== undefined && next !== native.claimant) {
      if (native.claimant !== undefined) native.claimant.pendingLoad = undefined;
      native.claimant = next;
    }
    return;
  }
  if (candidates.length === 0 || (native.owner !== undefined && candidates.includes(native.owner))) return;
  own(native, candidates.find((attachment) => !attachment.slot?.covered) ?? candidates[0] ?? native.attachments[0]);
}

/** Makes `next` the owner of `native`: its view moves to `next`'s window, its page going on (UI-1721). */
function own(native: Native, next: Attachment | undefined): void {
  const previous = native.owner;
  if (next === undefined || previous === next || native.moving) return;
  const contents = native.view.webContents;
  if (
    previous !== undefined &&
    (native.fullscreen || native.exiting !== undefined || native.unconfirmed !== undefined)
  ) {
    // Out of fullscreen in its window first, whoever asked it to leave: Electron restores the window its page is in
    // when it leaves (UI-1725).
    native.moving = true;
    native.left = previous.host;
    native.claimant = next;
    void leaveFullscreen(native, previous.host).then((left) => {
      native.moving = false;
      if (contents.isDestroyed()) return;
      // Still in fullscreen as far as anyone knows: it stays where it is (Escape ends it there), unless its owner went.
      if (!left) {
        for (const attachment of native.attachments) attachment.pendingLoad = undefined;
        native.claimant = undefined;
        if (native.owner !== undefined) {
          // It stays where it is; still in fullscreen if its page did not say it left (Escape ends it there).
          native.fullscreen = native.unconfirmed?.guest === true;
          return;
        }
        // Its owner went meanwhile: it goes nowhere while still in fullscreen.
        native.moving = true;
        stuck(native, native.left ?? previous.host, () => rehome(native, native.left ?? previous.host));
        return;
      }
      // Its owner may have gone meanwhile; else the focus may have moved: whoever has it now takes the page (its owner
      // keeps it if it got it back).
      const claimant = native.claimant;
      if (native.owner === undefined) rehome(native, native.left ?? previous.host);
      else if (focusedCandidates(native).length > 0) claim(native);
      // No window has the focus now: the one that had it when it asked gets the page (and its URL).
      else if (claimant !== undefined && native.attachments.includes(claimant) && alive(claimant.host))
        own(native, claimant);
      // A URL asked for on the way by a placeholder that did not take the page is moot.
      native.claimant = undefined;
      for (const attachment of native.attachments) attachment.pendingLoad = undefined;
    });
    return;
  }
  const focused = !contents.isDestroyed() && contents.isFocused();
  ownerChanged(native);
  native.owner = next;
  native.frozen = 0;
  native.generation += 1;
  native.view.setVisible(false);
  native.hidden = true;
  next.host.window.contentView.addChildView(native.view);
  // A page in fullscreen in that window stays above it (UI-1725).
  for (const other of new Set(next.host.placed.values()))
    if (other !== native && other.fullscreen && other.owner?.host === next.host)
      next.host.window.contentView.addChildView(other.view);
  const guest = guests.get(contents.id);
  if (guest !== undefined) {
    guest.host = next.host;
    guest.id = next.id;
    for (const text of guest.held ?? []) next.host.report("message", next.id, text);
    delete guest.held;
    delete guest.heldSize;
  }
  applySetup(native, next);
  // What its new owner asked for on the way: loaded now; what the others did not get there is moot.
  const load = next.pendingLoad;
  for (const attachment of native.attachments) attachment.pendingLoad = undefined;
  if (load !== undefined && load !== contents.getURL() && guestNavigation(load, native.origin))
    contents.loadURL(load).catch(() => {});
  // Shown in its new place first: the mirror's still left behind is a capture of the view, which must show for that.
  show(native, next);
  if (previous !== undefined && native.attachments.includes(previous)) {
    if (focused) previous.host.report("focused", previous.id, false);
    // Its capture in flight was for its old role and goes unused: a new one (the window's script keeps a mirror
    // already running).
    const mirrored = previous.mirrored;
    previous.mirrored = false;
    if (previous.slot?.visible) show(native, previous);
    else if (mirrored) thaw(previous, native);
  }
}

/** The owner's setup becomes its kept page's: a change reloads it (UI-1723). */
function applySetup(native: Native, owner: Attachment): void {
  const guest = guests.get(native.view.webContents.id);
  if (!native.ownSetup || guest === undefined) return;
  const setup = readSetup(owner.setup);
  if (JSON.stringify(setup) === JSON.stringify(guest.next ?? guest.setup)) return;
  // Its next document takes it (its preload asks at its start): a reload that does not go through (a 204, cancelled)
  // leaves the page as it was, its setup with it.
  guest.next = setup;
  native.forceUnload = true;
  native.view.webContents.reload();
}

/** Shows `native` in `attachment`'s placeholder as its slot says: the view itself for its owner, else a mirror. */
function show(native: Native, attachment: Attachment): void {
  const slot = attachment.slot;
  const visible = slot?.visible === true && alive(attachment.host);
  if (native.owner !== attachment) {
    if (visible && !attachment.mirrored) mirror(native, attachment, 0);
    else if (!visible && attachment.mirrored) thaw(attachment, native);
    return;
  }
  if (slot === undefined || !alive(attachment.host)) return;
  const window = attachment.host.window;
  if (!slot.visible) {
    // Hidden: it leaves fullscreen too (UI-1725), even when its view was hidden already (a late entry).
    native.frozen = 0;
    hide(native, attachment.host);
    if (native.fullscreen) void leaveFullscreen(native, attachment.host);
    if (attachment.mirrored) thaw(attachment, native);
    return;
  }
  if (native.fullscreen && slot.covered) {
    // omfp's own UI over it (a menu, a picker, a prompt) shows: the page leaves fullscreen (UI-1725).
    void leaveFullscreen(native, attachment.host);
  }
  if (native.fullscreen) {
    // A page in HTML fullscreen fills its window (UI-1725).
    const [width = 0, height = 0] = window.getContentSize();
    native.view.setBounds({ x: 0, y: 0, width, height });
    reveal(native, attachment);
    return;
  }
  const zoom = window.webContents.getZoomFactor();
  native.view.setBounds({
    x: Math.round(slot.x * zoom),
    y: Math.round(slot.y * zoom),
    width: Math.max(0, Math.round(slot.w * zoom)),
    height: Math.max(0, Math.round(slot.h * zoom)),
  });
  if (slot.covered) {
    freeze(native, attachment);
  } else {
    reveal(native, attachment);
  }
}

/** The owner's view shows, uncovered: its capture goes. */
function reveal(native: Native, attachment: Attachment): void {
  native.generation += 1;
  native.frozen = 0;
  if (native.hidden) {
    native.view.setVisible(true);
    native.hidden = false;
  }
  if (attachment.mirrored) thaw(attachment, native);
}

/** Hides `native`, giving the keys back to omfp's page if it had them (UI-688). */
function hide(native: Native, host: Host): void {
  if (native.hidden) return;
  const contents = native.view.webContents;
  const focused = !contents.isDestroyed() && contents.isFocused();
  native.view.setVisible(false);
  native.hidden = true;
  if (focused && alive(host)) host.window.webContents.focus();
  // A hidden page leaves fullscreen (UI-1725).
  void leaveFullscreen(native, host);
}

/** Shows a mirror of `native` in its owner's placeholder, then hides the view once the page shows it. */
function freeze(native: Native, attachment: Attachment): void {
  if (native.frozen !== 0) return;
  native.generation += 1;
  const generation = native.generation;
  native.frozen = generation;
  const done = () => {
    attachment.host.uncaptured(attachment.id, generation);
    if (native.frozen === generation && native.owner === attachment) hide(native, attachment.host);
  };
  if (native.hidden) {
    // Already hidden (it was not visible, or showed elsewhere): only its placeholder needs the mirror, asked anew for
    // this role (the window's script keeps a mirror already running).
    mirror(native, attachment, generation);
    return;
  }
  attachment.host.captured(attachment.id, generation, done);
  mirror(native, attachment, generation);
  setTimeout(done, CAPTURE_TIMEOUT_MS);
}

/**
 * Shows a still capture of `native`'s page in `attachment`'s placeholder, under a live mirror of it (Chromium's tab
 * capture) once that runs (UI-1722). `generation` 0: a placeholder that is not the owner, which the mirror fills.
 */
function mirror(native: Native, attachment: Attachment, generation: number): void {
  attachment.mirrored = true;
  const contents = native.view.webContents;
  if (contents.isDestroyed() || !alive(attachment.host)) return;
  let source: string | undefined;
  try {
    source = contents.getMediaSourceId(attachment.host.window.webContents);
    const now = performance.now();
    const grants = (mirrorGrants.get(contents.id) ?? []).filter((grant) => grant.deadline > now);
    mirrorGrants.set(contents.id, [...grants, { deadline: now + MIRROR_GRANT_MS }]);
  } catch {
    source = undefined;
  }
  const bounds = native.view.getBounds();
  const zoom = attachment.host.window.webContents.getZoomFactor();
  const size = { width: bounds.width / zoom, height: bounds.height / zoom };
  const live = source === undefined ? null : { source, ...size };
  // No source to mirror from (yet): the still for now, and another try.
  if (source === undefined) retryMirror(native, attachment);
  const current = () =>
    attachment.mirrored && (generation === 0 ? native.owner !== attachment : native.frozen === generation);
  contents
    .capturePage()
    .then((image) => (image.isEmpty() ? null : `data:image/jpeg;base64,${image.toJPEG(80).toString("base64")}`))
    .catch(() => null)
    .then((still) => {
      if (!current()) return;
      attachment.host.report("freeze", attachment.id, generation, still, live, contents.id);
      // Nothing to show (no frame yet, no live capture): another try.
      if (still === null && live === null) retryMirror(native, attachment);
    });
}

function thaw(attachment: Attachment, native: Native): void {
  attachment.mirrored = false;
  attachment.retries = 0;
  clearTimeout(attachment.retry);
  attachment.retry = undefined;
  attachment.host.report("thaw", attachment.id, native.view.webContents.id);
}

/** A mirror of `contents` settled without asking for a capture: one grant it was given goes unused (UI-1722). */
function mirrorSettled(contents: WebContents): void {
  const grants = (mirrorGrants.get(contents.id) ?? []).slice(1);
  if (grants.length === 0) mirrorGrants.delete(contents.id);
  else mirrorGrants.set(contents.id, grants);
}

/** A window's mirror failed or ended: it tries again a few times while its placeholder still mirrors (UI-1722). */
function retryMirror(native: Native, attachment: Attachment): void {
  if (attachment.retry !== undefined) return;
  attachment.retries += 1;
  attachment.retry = setTimeout(
    () => {
      attachment.retry = undefined;
      if (!native.attachments.includes(attachment) || !attachment.mirrored) return;
      const generation = native.owner === attachment ? native.frozen : 0;
      if (native.owner === attachment && generation === 0) return;
      mirror(native, attachment, generation);
    },
    Math.min(1_000 * attachment.retries, MIRROR_RETRY_MAX_MS),
  );
}

/** Ends `native`'s HTML fullscreen, restoring the window it took into fullscreen (UI-1725). */
function leaveFullscreen(native: Native, host: Host): Promise<boolean> {
  const contents = native.view.webContents;
  if (native.exiting !== undefined) return native.exiting;
  if (contents.isDestroyed() || (!native.fullscreen && native.unconfirmed === undefined)) return Promise.resolve(true);
  if (native.fullscreen) {
    native.fullscreen = false;
    fullscreenEnded(native);
    // The window it took into fullscreen is followed from the start: on macOS `isFullScreen()` turns false before its
    // transition ends, and only `leave-full-screen` says it did.
    const windowWas = host.tookFullscreen(contents.id) && !host.window.isDestroyed() && host.window.isFullScreen();
    unconfirm(native, host, true, windowWas);
    // Through the page's isolated preload: no user activation for the page, nothing of its own world to call.
    // During AppKit entry an immediate exit can leave the DOM fullscreen after Electron reports a leave.
    // The same entry's native event will send the request. The original deadline still runs below.
    if (native.entering === undefined) contents.send("omfp:exit-fullscreen", true);
  }
  const exiting = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      // Not confirmed in time: no success. A window the page took into fullscreen is given back all the same; the
      // page stays unconfirmed (and goes nowhere) until both say they left.
      if (native.exiting === exiting) native.exiting = undefined;
      const pending = native.unconfirmed;
      if (pending?.window && !host.window.isDestroyed() && host.window.isFullScreen()) host.window.setFullScreen(false);
      resolve(false);
    }, FULLSCREEN_EXIT_MS);
    whenConfirmed(native, () => {
      clearTimeout(timer);
      if (native.exiting === exiting) native.exiting = undefined;
      resolve(true);
    });
  });
  native.exiting = exiting;
  return exiting;
}

/**
 * `native`'s fullscreen exit waits for the page (`guest`) and the window it took into fullscreen (`window`) to say
 * they left (UI-1725): nothing moves it before.
 */
function unconfirm(native: Native, host: Host, guest: boolean, window: boolean): void {
  const pending = native.unconfirmed ?? { guest: false, window: false, waiting: [] };
  pending.guest ||= guest;
  if (window && !pending.window) {
    pending.window = true;
    pending.host = host;
    host.window.once("leave-full-screen", () => {
      if (native.unconfirmed === pending) confirm(native, "window");
    });
  }
  native.unconfirmed = pending;
  if (!pending.guest && !pending.window) confirm(native, "guest");
}

/** The page or its window said it left fullscreen; once both did, what waited for it goes on. */
function confirm(native: Native, part: "guest" | "window" | "all"): void {
  const pending = native.unconfirmed;
  if (pending === undefined) return;
  if (part === "all") {
    pending.guest = false;
    pending.window = false;
  } else pending[part] = false;
  if (pending.guest || pending.window) return;
  native.unconfirmed = undefined;
  for (const waiting of pending.waiting) waiting();
  claim(native);
}

/** Calls `then` once `native`'s fullscreen exit is confirmed (at once if none is pending). */
function whenConfirmed(native: Native, then: () => void): void {
  if (native.unconfirmed === undefined) then();
  else native.unconfirmed.waiting.push(then);
}

function closeNative(native: Native): void {
  clearTimeout(native.timer);
  // No placeholder takes it any more: one mounting with its key now gets a page of its own.
  native.closing = true;
  if (native.key !== undefined && kept.get(keptName(native.origin, native.key)) === native)
    kept.delete(keptName(native.origin, native.key));
  if (!native.view.webContents.isDestroyed()) native.view.webContents.close();
}

/** What every native view's page does: its finds, its fullscreen, and its going. */
function watchNative(native: Native): void {
  const contents = native.view.webContents;
  const id = contents.id;
  contents.on("found-in-page", (_event, result) => {
    const asked = native.finds.get(result.requestId);
    if (!result.finalUpdate || asked === undefined) return;
    native.finds.delete(result.requestId);
    asked.attachment.host.report("answered", asked.attachment.id, asked.key, {
      matches: result.matches,
      active: result.activeMatchOrdinal,
    });
  });
  // A new document has none of the last one's camera or microphone (UI-1724).
  contents.on("did-navigate", () => {
    native.capturing = false;
    native.forceUnload = false;
  });
  // A reload that did not go through: the page keeps its `beforeunload` say from now on, and its setup.
  contents.on("did-stop-loading", () => {
    native.forceUnload = false;
    const guest = guests.get(id);
    if (guest !== undefined) delete guest.next;
  });
  // A reload for a new setup goes through, whatever the page's `beforeunload` says (UI-1723).
  contents.on("will-prevent-unload", (event) => {
    if (native.forceUnload) event.preventDefault();
  });
  // A crashed page leaves fullscreen without saying so: its window comes back, its view to its slot (UI-1725).
  contents.on("render-process-gone", () => {
    // A page that is gone confirms nothing more: its part is done; the window it took into fullscreen is given back,
    // and its own exit confirms the rest (UI-1725).
    const pending = native.unconfirmed;
    const window = pending?.window ? pending.host?.window : undefined;
    if (window !== undefined && !window.isDestroyed() && window.isFullScreen())
      setImmediate(() => !window.isDestroyed() && window.isFullScreen() && window.setFullScreen(false));
    else if (pending?.window) confirm(native, "window");
    confirm(native, "guest");
    const owner = native.owner;
    const took =
      native.tookWindow?.host ?? (native.fullscreen && owner?.host.tookFullscreen(id) ? owner.host : undefined);
    native.tookWindow = undefined;
    if (took !== undefined) {
      took.leftFullscreen(id, false);
      // The window it took into fullscreen comes back; until it says it did, the page moves nowhere (UI-1725).
      if (!took.window.isDestroyed() && took.window.isFullScreen() && native.unconfirmed?.window !== true)
        unconfirm(native, took, false, true);
      setImmediate(() => {
        if (!took.window.isDestroyed() && took.window.isFullScreen()) took.window.setFullScreen(false);
      });
    }
    if (!native.fullscreen) return;
    native.fullscreen = false;
    fullscreenEnded(native);
    if (owner === undefined || !alive(owner.host)) return;
    if (native.attachments.includes(owner)) show(native, owner);
    claim(native);
  });
  contents.on("enter-html-full-screen", () => {
    native.fullscreen = true;
    if (native.owner === undefined) return;
    // Its window's script watches the whole window for omfp's dialogs now.
    native.owner.host.report("fullscreened", native.owner.id, true);
    // Above the window's other native views too, and as large as its window, whose own fullscreen comes later.
    const host = native.owner.host;
    const window = host.window;
    const entry = host.waitsForNativeEntry() ? Symbol() : undefined;
    native.entering = entry;
    window.contentView.addChildView(native.view);
    const resized = () => {
      if (native.fullscreen && native.owner !== undefined && native.owner.host.window === window)
        show(native, native.owner);
    };
    const entered = () => {
      if (entry !== undefined && native.entering === entry) {
        native.entering = undefined;
        if (native.unconfirmed?.guest && !contents.isDestroyed()) {
          // A covered entry can begin its exit before the permission callback records who took the window.
          if (host.tookFullscreen(id)) unconfirm(native, host, true, true);
          contents.send("omfp:exit-fullscreen", true);
        }
      }
      resized();
    };
    window.on("resize", resized);
    window.on("enter-full-screen", entered);
    const forget = () => {
      if (native.entering === entry) native.entering = undefined;
      contents.removeListener("leave-html-full-screen", forget);
      contents.removeListener("destroyed", forget);
      contents.removeListener("render-process-gone", forget);
      if (window.isDestroyed()) return;
      window.removeListener("resize", resized);
      window.removeListener("enter-full-screen", entered);
    };
    contents.once("leave-html-full-screen", forget);
    contents.once("destroyed", forget);
    contents.once("render-process-gone", forget);
    show(native, native.owner);
  });
  contents.on("leave-html-full-screen", () => {
    // Cancel even an exit which arrived before its document's first fullscreenchange (UI-1725).
    if (native.unconfirmed?.guest && !contents.isDestroyed()) contents.send("omfp:exit-fullscreen", false);
    native.fullscreen = false;
    fullscreenEnded(native);
    const owner = native.owner;
    if (owner === undefined || !alive(owner.host)) {
      confirm(native, "guest");
      return;
    }
    // Electron gives its window back itself, but not for a page that crashed, whose loss it reports right after this
    // (UI-1725): which window it took is kept for that a moment.
    if (owner.host.tookFullscreen(id)) {
      const took = { host: owner.host };
      native.tookWindow = took;
      setTimeout(() => {
        if (native.tookWindow === took) native.tookWindow = undefined;
      }, FULLSCREEN_EXIT_MS);
    }
    const window = owner.host.window;
    // (Its window's own exit may have ended just before, or not yet: macOS turns `isFullScreen()` false early.)
    const windowLeft = performance.now() - owner.host.leftFullscreenAt < FULLSCREEN_SETTLED_MS;
    if (native.tookWindow !== undefined && !windowLeft && native.unconfirmed?.window !== true) {
      // Its window still leaves fullscreen (asynchronously on macOS): nothing moves the page before (UI-1725).
      unconfirm(native, owner.host, false, true);
      const pending = native.unconfirmed;
      setImmediate(() => {
        if (pending?.window && native.unconfirmed === pending && !window.isDestroyed() && window.isFullScreen())
          window.setFullScreen(false);
      });
    }
    owner.host.leftFullscreen(id, false);
    if (native.attachments.includes(owner)) show(native, owner);
    // The page's part confirmed (its window's may still come); the focused window may want it now.
    confirm(native, "guest");
    claim(native);
  });
  contents.on("destroyed", () => {
    // Nothing else forgets a native view: its setup, its placeholders, what it held.
    clearTimeout(native.timer);
    guests.delete(id);
    mirrorGrants.delete(id);
    if (native.key !== undefined && kept.get(keptName(native.origin, native.key)) === native)
      kept.delete(keptName(native.origin, native.key));
    const owner = native.owner;
    native.owner = undefined;
    if (owner !== undefined) {
      if (native.fullscreen) owner.host.leftFullscreen(id, true);
      if (!owner.host.window.isDestroyed()) owner.host.window.contentView.removeChildView(native.view);
    }
    for (const attachment of native.attachments.splice(0)) {
      if (attachment.host.placed.get(attachment.id) === native) attachment.host.placed.delete(attachment.id);
      if (attachment.mirrored) attachment.host.report("thaw", attachment.id, id);
      attachment.host.report("closed", attachment.id, id);
    }
  });
  watchGuest(contents, native.origin);
}

/** Every widget page's navigation policy, new windows and reports; `host`: a `<webview>`'s window. */
function watchGuest(contents: WebContents, origin: string, host?: Host): void {
  const allowed = (event: { preventDefault(): void; url: string }) => {
    if (!guestNavigation(event.url, origin)) event.preventDefault();
  };
  contents.on("will-frame-navigate", allowed);
  contents.on("will-redirect", allowed);
  contents.setWindowOpenHandler((details) => {
    const guest = guests.get(contents.id);
    // A kept page no window shows opens nothing: nobody would get its new window (UI-1724).
    if (guest !== undefined && parked(contents)) return { action: "deny" };
    if (guest === undefined || !guest.setup.windows) {
      // A failed load shows in the page itself (or was superseded by a newer one).
      if (guestNavigation(details.url, origin)) contents.loadURL(details.url).catch(() => {});
      return { action: "deny" };
    }
    return guest.host.open(contents, guest, details);
  });
  contents.on("before-input-event", (event, input) => guests.get(contents.id)?.host.shortcut(contents, event, input));
  // The user's input reaching the page, in any of its frames: what lets it open a window as asked (UI-696).
  contents.on("input-event", (_event, input) => {
    if (ACTIVATING.has(input.type)) activations.set(contents.id, performance.now());
  });
  // A new document starts without the last one's.
  contents.on("did-navigate", () => activations.delete(contents.id));
  contents.once("destroyed", () => activations.delete(contents.id));
  if (host !== undefined) {
    host.watchGuestFullscreen(contents);
    return;
  }
  // A native view reports through the main process, to every placeholder it has (UI-1723); a `<webview>`'s element
  // does it in the window's script.
  const everyone = (name: string, ...args: unknown[]) => {
    for (const attachment of guests.get(contents.id)?.native?.attachments ?? [])
      attachment.host.report(name, attachment.id, ...args);
  };
  const owner = (name: string, ...args: unknown[]) => {
    const guest = guests.get(contents.id);
    if (guest?.id) guest.host.report(name, guest.id, ...args);
  };
  const navigated = () =>
    everyone(
      "navigated",
      contents.getURL(),
      contents.navigationHistory.canGoBack(),
      contents.navigationHistory.canGoForward(),
    );
  contents.on("did-navigate", navigated);
  contents.on("did-navigate-in-page", (_event, _url, main) => main && navigated());
  contents.on("did-finish-load", () => everyone("loaded"));
  contents.on("focus", () => owner("focused", true));
  contents.on("blur", () => owner("focused", false));
  contents.on("context-menu", (_event, params) => guests.get(contents.id)?.host.menu(contents, params));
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
    guests.set(guestId, { id, host, setup: readSetup(setup ?? {}) });
    guest.once("destroyed", () => guests.delete(guestId));
    return true;
  });
  ipcMain.handle("omfp:adopt", (event, id: unknown, token: unknown) => {
    const host = owner(event);
    return typeof id === "string" && typeof token === "string" ? host?.adopt(id, token) : undefined;
  });
  ipcMain.handle("omfp:keep", (event, id: unknown, key: unknown, setup: unknown, url: unknown, popup: unknown) => {
    const host = owner(event);
    if (
      host === undefined ||
      typeof id !== "string" ||
      typeof key !== "string" ||
      key === "" ||
      Buffer.byteLength(key) > MAX_KEY ||
      typeof setup !== "string" ||
      typeof url !== "string" ||
      (popup !== undefined && popup !== null && typeof popup !== "string")
    )
      return undefined;
    return host.keep(id, key, setup, url, typeof popup === "string" ? popup : undefined);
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
    // A new document starts: the setup it was reloaded for is its own now.
    if (guest?.next !== undefined) {
      guest.setup = guest.next;
      delete guest.next;
    }
    // A `<webview>` posts straight to its embedder's page; a native view's page through here.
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
    const size = (guest.heldSize ?? 0) + text.length;
    // (A kept page, which may wait a while, holds a bounded number of posts too; a popup only their size, UI-698.)
    const room = guest.native?.key === undefined || held === undefined || held.length < MAX_HELD_POSTS;
    if (held !== undefined && size <= MAX_HELD && room) {
      held.push(text);
      guest.heldSize = size;
    }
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
      if (host !== undefined) watchGuest(guest, host.origin, host);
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

/** The window showing widget page `contents` (a `<webview>` or a native view's owner); `undefined` for anything else. */
export function guestHost(contents: WebContents): Host | undefined {
  const guest = guests.get(contents.id);
  // A popup no placeholder took yet follows its opener's window, wherever that went (UI-698); a window that is gone
  // decides nothing.
  const native = guest?.native;
  const opener = native?.owner === undefined && native?.opener !== undefined ? guests.get(native.opener) : undefined;
  const host = opener?.host ?? guest?.host;
  return host === undefined || host.window.isDestroyed() ? undefined : host;
}

/**
 * Whether widget page `contents` is a kept page no placeholder shows (UI-1724): its window's settings still apply to
 * it (downloads, permissions), but nothing may ask the user on its behalf.
 */
export function parked(contents: WebContents): boolean {
  const native = guests.get(contents.id)?.native;
  // Its owner may still hold its view while the page leaves fullscreen: it is parked all the same.
  return native?.key !== undefined && (native.owner === undefined || !native.attachments.includes(native.owner));
}

/** Widget page `contents` was granted the camera or microphone (UI-1724). */
export function noteCapture(contents: WebContents): void {
  const native = guests.get(contents.id)?.native;
  if (native !== undefined) native.capturing = true;
}

/** No placeholder has `native` any more: its sound stops at once, and a page capturing camera or microphone closes. */
function silence(native: Native): boolean {
  const contents = native.view.webContents;
  if (contents.isDestroyed()) return false;
  if (native.capturing) {
    closeNative(native);
    return false;
  }
  if (!contents.isAudioMuted()) {
    native.muted = true;
    contents.setAudioMuted(true);
  }
  return true;
}

/**
 * Whether widget page `contents` fills a view of its own like a `<webview>` does: a page kept under a key (UI-1720,
 * UI-1725), which gets a `<webview>`'s permissions (fullscreen); popups do not (UI-1612).
 */
export function fillsView(contents: WebContents): boolean {
  return contents.getType() === "webview" || guests.get(contents.id)?.native?.fills === true;
}

/**
 * Whether a capture of native view `contents` is one of the mirrors omfp asked for (UI-1722), which uses up one grant
 * (`take`). Chromium asks the captured page's session for `display-capture` when a window mirrors it, naming the
 * capturing page's origin as `securityOrigin`: it must be the daemon's, which no widget page can have (UI-671), with a
 * grant the main process gave out with a source id. A widget page asking for a capture of its own (`getDisplayMedia`,
 * a legacy screen source) names its own origin and gets nothing from here.
 */
export function mirrorGranted(contents: WebContents, take: boolean, securityOrigin: string | undefined): boolean {
  const native = guests.get(contents.id)?.native;
  if (native === undefined || securityOrigin === undefined || URL.parse(securityOrigin)?.origin !== native.origin)
    return false;
  const now = performance.now();
  const grants = (mirrorGrants.get(contents.id) ?? []).filter((grant) => grant.deadline > now);
  if (grants.length === 0) {
    mirrorGrants.delete(contents.id);
    return false;
  }
  mirrorGrants.set(contents.id, take ? grants.slice(1) : grants);
  return true;
}

/** Its windows' scripts stop watching for dialogs over `native`'s page, out of fullscreen (UI-1725). */
function fullscreenEnded(native: Native): void {
  for (const attachment of native.attachments) attachment.host.report("fullscreened", attachment.id, false);
}

function ownerChanged(native: Native): void {
  for (const watcher of [...(native.ownerWatchers ?? [])]) watcher();
}

/**
 * Calls `changed` once native page `contents` changes owner or loses it (UI-1724): what was asked for it in its
 * window (a media prompt) is moot then. Answers how to stop; nothing for a `<webview>`.
 */
export function watchOwner(contents: WebContents, changed: () => void): () => void {
  const native = guests.get(contents.id)?.native;
  if (native === undefined) return () => {};
  native.ownerWatchers ??= new Set();
  const watchers = native.ownerWatchers;
  const once = () => {
    watchers.delete(once);
    changed();
  };
  watchers.add(once);
  return () => watchers.delete(once);
}
