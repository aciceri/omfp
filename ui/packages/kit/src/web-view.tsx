/**
 * The kit's `WebView` (UI-670..UI-672, UI-675, UI-682, UI-685, UI-687, UI-688, UI-696, UI-698): a web page alone,
 * filling its container — a placeholder the desktop window draws a native web view over where the window defines
 * `__omfpWebViews`, a sandboxed frame elsewhere — with what a widget needs to build a browser around it (where the page
 * went, its loads, its new windows and popups, its closing, reload, back, forward), to talk with the page (scripts run
 * in it, messages either way), hand it the keyboard and take it back, and reserve shortcuts while it has focus
 * (UI-1611), and keep one page for every window under an `instanceKey` (UI-1720). Also `webFrameUrl`, the check of the URLs a
 * web view may show, and what omfp's menu over a native view's page needs (UI-1007): `webViewMenuOf`, the right click
 * the window reports, and `actOnWebView`, what an item does to the page.
 */

import {
  type HTMLAttributes,
  type ReactNode,
  type Ref,
  useCallback,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cx } from "./class.ts";
import { EmptyState } from "./feedback.tsx";

/**
 * The `sandbox` of a web frame (UI-672): its scripts run, and in its own origin (`allow-same-origin`: cookies, storage,
 * the dev servers and dashboards that need them), its forms submit and its links open new windows (the browser's tab,
 * the desktop's system browser). Never `allow-top-navigation*`: the framed page cannot navigate the window. It never
 * shares the window's origin either — {@link webFrameUrl} refuses the daemon's — or `allow-same-origin` with
 * `allow-scripts` would let it lift its own sandbox and read the daemon's token.
 */
export const WEB_FRAME_SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox";

/**
 * Whether the window draws web pages itself (UI-682): the desktop window defines `__omfpWebViews` in its page and draws
 * a native view over each `[data-omfp-web-view]` placeholder, where sites that refuse framing show too.
 */
export function hasNativeWebViews(): boolean {
  return "__omfpWebViews" in globalThis;
}

/** Why {@link webFrameUrl} refuses a URL. */
export type WebFrameRefusal = "missing" | "invalid" | "scheme" | "own-origin";

/** A URL a web view may show (`href`, normalized), or why it may not. */
export type WebFrameUrl = { ok: true; href: string } | { ok: false; reason: WebFrameRefusal };

/** A loopback host name: `localhost` (and `*.localhost`), `127.0.0.0/8`, `[::1]`, `0.0.0.0`. */
function isLoopback(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
    hostname === "[::1]" ||
    hostname === "0.0.0.0"
  );
}

/** The port `url` reaches: its own, else its scheme's. */
function port(url: URL): string {
  return url.port === "" ? (url.protocol === "https:" ? "443" : "80") : url.port;
}

/**
 * Checks what a web view may show (UI-671): an absolute `http:` or `https:` URL — any site, `localhost` and
 * `127.0.0.1` included — but never the window's own origin `own` (the daemon's, `location.origin`), nor a loopback
 * alias of it (`localhost:7420` beside `127.0.0.1:7420`). `javascript:`, `data:`, `blob:`, `file:` and relative URLs
 * are refused.
 */
export function webFrameUrl(text: unknown, own: string): WebFrameUrl {
  if (typeof text !== "string" || text.trim() === "") {
    return { ok: false, reason: "missing" };
  }
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "scheme" };
  }
  const window = URL.canParse(own) ? new URL(own) : undefined;
  if (
    window !== undefined &&
    (url.origin === window.origin ||
      (port(url) === port(window) && isLoopback(url.hostname) && isLoopback(window.hostname)))
  ) {
    return { ok: false, reason: "own-origin" };
  }
  return { ok: true, href: url.href };
}

/** The words of a web view: what it says of a URL it refuses; the kit's are English. */
export interface WebViewTexts {
  missing: string;
  invalid: string;
  scheme: string;
  ownOrigin: string;
  /** The hint under a refused URL. */
  refusedUrlHint: string;
}

export const WEB_VIEW_TEXTS: WebViewTexts = {
  missing: "No URL to show",
  invalid: "Not a URL",
  scheme: "Only http and https pages can show here",
  ownOrigin: "omfp's own pages cannot show in a frame",
  refusedUrlHint: "Give an absolute http:// or https:// URL, e.g. http://localhost:5173/.",
};

const REFUSAL_TITLE: Readonly<Record<WebFrameRefusal, keyof WebViewTexts>> = {
  missing: "missing",
  invalid: "invalid",
  scheme: "scheme",
  "own-origin": "ownOrigin",
};

/** Where a web view's page went (UI-685): `canGoBack` and `canGoForward` are `null` where the window cannot tell. */
export interface WebViewLocation {
  url: string;
  canGoBack: boolean | null;
  canGoForward: boolean | null;
}

/**
 * A page's link to a new window (UI-696): `url`, and whether a user's gesture asked for it (a `target="_blank"` link
 * clicked, a middle or Ctrl click, the context menu's "Open Link in New Window") or a script did without one
 * (`window.open` outside a click).
 *
 * `popup` (UI-698, Linux desktop only): the page's `window.open` with a user's gesture got a view of its own, related to
 * the opener's: the new page has `window.opener`, and the opener a live handle on it (`location`, `closed`, `close()`,
 * `postMessage`). The view waits, hidden, for a `WebView` given this token as its `popup`, and closes if none takes it
 * within 10 s. `url` is where the page opened it, `about:blank` for nowhere yet.
 */
export interface WebViewWindowRequest {
  url: string;
  userGesture: boolean;
  popup?: string;
}

/**
 * A right click in a native view's page that the page left alone, as the Linux desktop window reports it (UI-1007):
 * the view's placeholder, where (the window's page's CSS pixels), the link and image under the pointer, whether it was
 * in a text field or on selected text, and whether the page can go back or forward. The window opens no menu of its
 * own there: omfp's opens instead.
 */
export interface WebViewMenu {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly link: string | undefined;
  readonly image: string | undefined;
  readonly editable: boolean;
  readonly selection: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}

/** What omfp's menu over a native view's page does to it (UI-1007): an editing command, or the handle's own. */
export type WebViewMenuAction = "cut" | "copy" | "paste" | "selectAll" | "back" | "forward" | "reload";

/** The event the window's script dispatches on a view's placeholder for a right click in its page; it bubbles. */
export const WEB_VIEW_MENU_EVENT = "omfp-web-view-menu";

/** What a widget can ask of its web view's page (UI-685, UI-687, UI-688). */
export interface WebViewHandle {
  /** Whether the page is a native view of the window (UI-682): `back` and `forward` work only then. */
  readonly native: boolean;
  /** Loads the page again: the page it shows now in a native view, `url` in a frame. */
  reload(): void;
  back(): void;
  forward(): void;
  /**
   * Gives the page the keyboard focus (UI-688): the keys go to it, not to omfp's window, until {@link blur}, a click
   * in omfp, or something covering the page. A covered or hidden native view does not take it.
   */
  focus(): void;
  /** Gives the keyboard focus back to omfp's window if the page has it (UI-688). */
  blur(): void;
  /**
   * Sends the page `data` (UI-687): in a native view, as JSON to the listeners of the page's
   * `window.omfp.listen(listener)`, which exists only while `onMessage` is given (data without a JSON form throws;
   * over 1 MiB of JSON is dropped); in a frame, `postMessage(data, "*")` to its window.
   */
  post(data: unknown): void;
  /**
   * Finds `text` in the page (UI-685) and selects the match after the active one (`next`; backwards with `forward:
   * false`); answers how many matches there are and which is active, or `null` where the window cannot find (a frame).
   */
  find(text: string, options?: WebViewFindOptions): Promise<WebViewFound | null>;
  /** Ends a find, clearing its selection. */
  stopFind(): void;
  /**
   * Adds `css` to the page it shows now (native views only: a frame ignores it). The next page loses it: `scripts`
   * restyle every page.
   */
  insertCSS(css: string): Promise<void>;
  /**
   * Closes the page kept under the view's `instanceKey` now, in every window (UI-1724): each of its `WebView`s gets
   * `onClose`. Without an `instanceKey`, and in a frame, it does nothing.
   */
  close(): void;
}

/** How {@link WebViewHandle.find} looks. */
export interface WebViewFindOptions {
  /** Backwards when `false`. */
  forward?: boolean;
  matchCase?: boolean;
  /** The next match of the same text, rather than a new find. */
  next?: boolean;
}

/** What {@link WebViewHandle.find} found: the matches, and the 1-based active one (0: none). */
export interface WebViewFound {
  matches: number;
  active: number;
}

/** A native guest shortcut (UI-1611). All four modifiers must match; omitted modifiers mean false. */
export interface WebViewShortcut {
  /** The widget-defined identifier passed to `onShortcut`. */
  id: string;
  /** A `KeyboardEvent.key` value, matched case-insensitively (e.g. "l" or "Escape"). */
  key: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  meta?: boolean;
}

export interface WebViewProps extends Omit<HTMLAttributes<HTMLElement>, "title" | "children" | "onLoad"> {
  /** The page: an absolute `http(s)` URL other than the window's own origin (see {@link webFrameUrl}). */
  url: unknown;
  /** The page's accessible name; default: the URL's host. */
  title?: string | undefined;
  /** The page went elsewhere (a link followed, a redirect): native views only, a frame's page cannot be followed. */
  onNavigate?: ((location: WebViewLocation) => void) | undefined;
  /** The page finished loading. */
  onLoad?: (() => void) | undefined;
  /**
   * A message from the page (UI-687): in a native view, what the page passed to `window.omfp.post(data)` (defined
   * only while `onMessage` is given), as JSON; in a frame, what it passed to `parent.postMessage(data, "*")`. It comes
   * from the page: check it before using it.
   */
  onMessage?: ((data: unknown) => void) | undefined;
  /**
   * The page asked for a new window (UI-696): while given, a native view's links to new windows (`target="_blank"`,
   * middle and Ctrl clicks, the context menu's "Open Link in New Window", `window.open`) load nothing and come here,
   * for the widget to open where it wants (another tab, the same view); without it they open in the view itself. A
   * link's new page has no `window.opener`. On the Linux desktop a script's `window.open` with a user's gesture comes
   * with a `popup` token instead (UI-698): show it in a `WebView` given that `popup`, and the page keeps its opener. A
   * frame never calls it: its links to new windows open in the browser. Giving it or taking it away makes a new view.
   */
  onOpenWindow?: ((request: WebViewWindowRequest) => void) | undefined;
  /**
   * The view of a page's new window to show (UI-698): the `popup` token of an `onOpenWindow` request, with its `url` —
   * `about:blank` included — as this `WebView`'s. Read when the native view is made: the view waiting under it is shown
   * as it is, loading nothing, and goes on as its page and opener drive it (follow it with `onNavigate`). Its page runs
   * its opener's `scripts` and posts through its opener's channel, to this `WebView`'s `onMessage`. When no view waits
   * under the token (taken, or closed after 10 s) a page `url` opens as usual, and `about:blank` calls `onClose`. Keep
   * passing it: whatever makes a new view later (`scripts`, `onMessage`, `onOpenWindow` changing) loses the opener. A
   * frame ignores it.
   */
  popup?: string | undefined;
  /**
   * The page closed itself (`window.close()`, or its opener's `close()` on it) or the popup it was to show is gone
   * (UI-698): native views on the Linux desktop only. The view stays until the widget removes it (closes its tab).
   */
  onClose?: (() => void) | undefined;
  /**
   * The page took (`true`) or lost (`false`) the keyboard focus (UI-688): a click in it, the handle's `focus` and
   * `blur`, a click in omfp, something covering it. A frame's is a best guess from the window's own focus.
   */
  onFocusChange?: ((focused: boolean) => void) | undefined;
  /** Native only. Reserve matching keydowns in this visible, focused guest (including its child frames). */
  shortcuts?: readonly WebViewShortcut[] | undefined;
  /** Called once per press, not on auto-repeat or during composition. Frames never call it. */
  onShortcut?: ((id: string) => void) | undefined;
  /**
   * Scripts run in a native view's page at document start, before its own (UI-687): what a user script does —
   * restyle the page, hide what is in the way, `window.omfp.post` what the widget needs. A change loads the page
   * anew. Frames run none: a page of another origin cannot be scripted.
   */
  scripts?: readonly string[] | undefined;
  /**
   * The page's identity across windows (UI-1720..UI-1725, native views only): every `WebView` given the same key on
   * the windows of one daemon shows one page — the same document, scroll, form, media and script state — instead of
   * one each. The visible one of the focused window shows it; the others show a live mirror of it, and focusing their
   * window brings the page there without reloading it. Its navigations and loads reach every `WebView` with the key;
   * its messages, new windows, focus changes, menu and shortcuts only the one showing it. The page loads the first
   * `url`; later `url` changes load only from the one showing it. Once no `WebView` has the key the page waits muted
   * for `ui.desktop.popupWait` (10 s), then closes; the handle's `close` closes it at once. Make keys unique among your
   * widgets (e.g. `${instance}:${tab.id}`), at most 16 KiB; give a new key for a fresh page. Keys are per daemon
   * address: the same daemon reached as `localhost` and `127.0.0.1` keeps two sets. A frame ignores it: each window has its
   * own.
   */
  instanceKey?: string | undefined;
  texts?: Partial<WebViewTexts>;
  ref?: Ref<WebViewHandle>;
}

/** The window's script (`__omfpWebViews`), where it defines one: the desktop window's (UI-682). */
function bridge(): Record<string, unknown> | undefined {
  const value: unknown = Reflect.get(globalThis, "__omfpWebViews");
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** Hands `command` for the native view of placeholder `id` to the window's script (UI-685, UI-688). */
function command(id: string, name: "reload" | "back" | "forward" | "focus" | "blur" | "stopFind"): void {
  const send = name === "stopFind" ? bridge()?.stopFind : bridge()?.command;
  if (typeof send === "function") {
    send(id, name);
  }
}

/** Asks the window's script to close the page kept for placeholder `id` (UI-1724). */
function closeKept(id: string): void {
  const send = bridge()?.close;
  if (typeof send === "function") {
    send(id);
  }
}

/** What the window's script answers for `find` or `insertCSS` on the native view of placeholder `id`. */
async function ask(id: string, name: "find" | "insertCSS", ...args: unknown[]): Promise<unknown> {
  const send = bridge()?.[name];
  return typeof send === "function" ? await send(id, ...args) : null;
}

/** Hands the window's script the widget's message for the page of placeholder `id` (UI-687). */
function post(id: string, data: unknown): void {
  const json = JSON.stringify(data);
  if (json === undefined) {
    throw new TypeError("WebView.post: the data has no JSON form");
  }
  const send = bridge()?.post;
  if (typeof send === "function") {
    send(id, json);
  }
}

/** Runs `action` of omfp's menu on the page of the native view of placeholder `id` (UI-1007). */
export function actOnWebView(id: string, action: WebViewMenuAction): void {
  if (action === "back" || action === "forward" || action === "reload") {
    command(id, action);
    return;
  }
  const send = bridge()?.edit;
  if (typeof send === "function") {
    send(id, action);
  }
}

/** The right click of a {@link WEB_VIEW_MENU_EVENT} the window's script dispatched; `undefined` for anything else. */
export function webViewMenuOf(event: Event): WebViewMenu | undefined {
  const detail: unknown = event instanceof CustomEvent ? event.detail : undefined;
  const id = event.target instanceof HTMLElement ? event.target.dataset.omfpWebView : undefined;
  if (typeof detail !== "object" || detail === null || id === undefined) {
    return undefined;
  }
  const field = (key: string): unknown => Reflect.get(detail, key);
  const text = (key: string): string | undefined => {
    const value = field(key);
    return typeof value === "string" ? value : undefined;
  };
  const [x, y] = [field("x"), field("y")];
  const flags = ["editable", "selection", "canGoBack", "canGoForward"].map(field);
  if (typeof x !== "number" || typeof y !== "number" || !flags.every((flag) => typeof flag === "boolean")) {
    return undefined;
  }
  return {
    id,
    x,
    y,
    link: text("link"),
    image: text("image"),
    editable: field("editable") === true,
    selection: field("selection") === true,
    canGoBack: field("canGoBack") === true,
    canGoForward: field("canGoForward") === true,
  };
}

/** The location of a navigation event the window's script dispatched; `undefined` for anything else. */
function locationOf(event: Event): WebViewLocation | undefined {
  const detail: unknown = event instanceof CustomEvent ? event.detail : undefined;
  if (typeof detail !== "object" || detail === null || !("url" in detail) || typeof detail.url !== "string") {
    return undefined;
  }
  const flag = (key: string): boolean | null => {
    const value: unknown = Reflect.get(detail, key);
    return typeof value === "boolean" ? value : null;
  };
  return { url: detail.url, canGoBack: flag("canGoBack"), canGoForward: flag("canGoForward") };
}

/** The request of a new-window event the window's script dispatched (UI-696, UI-698); `undefined` for anything else. */
function windowRequestOf(event: Event): WebViewWindowRequest | undefined {
  const detail: unknown = event instanceof CustomEvent ? event.detail : undefined;
  if (typeof detail !== "object" || detail === null) {
    return undefined;
  }
  const url: unknown = Reflect.get(detail, "url");
  const userGesture: unknown = Reflect.get(detail, "userGesture");
  const popup: unknown = Reflect.get(detail, "popup");
  if (typeof url !== "string" || typeof userGesture !== "boolean") {
    return undefined;
  }
  return typeof popup === "string" ? { url, userGesture, popup } : { url, userGesture };
}

/** The page a native view shows: `about:blank` too while it adopts a page's new window (UI-698). */
function viewUrl(url: unknown, native: boolean, popup: string | undefined): WebFrameUrl {
  if (native && popup !== undefined && url === "about:blank") {
    return { ok: true, href: url };
  }
  return webFrameUrl(url, globalThis.location?.origin ?? "");
}

/**
 * A web page filling its container, and nothing else (UI-670, UI-682): a native view of the window where it draws them
 * (the desktop app), so sites that refuse framing show too; elsewhere a sandboxed frame. Widgets build their own
 * browser around it from `onNavigate`, `onLoad`, `onOpenWindow`, `popup`, `onClose` and the handle's `reload`, `back`
 * and `forward` (UI-685, UI-696, UI-698), talk with the page through `scripts`, `onMessage` and the handle's `post`
 * (UI-687), and hand it the keyboard with the handle's `focus` and `blur`, following it with `onFocusChange` (UI-688);
 * the kit's `WebFrame` is one.
 */
export function WebView({
  url,
  title,
  onNavigate,
  onLoad,
  onMessage,
  onOpenWindow,
  popup,
  onClose,
  onFocusChange,
  shortcuts,
  onShortcut,
  scripts,
  instanceKey,
  texts,
  ref,
  className,
  ...props
}: WebViewProps): ReactNode {
  const words = { ...WEB_VIEW_TEXTS, ...texts };
  const native = hasNativeWebViews();
  const own = useId();
  // A placeholder per binding (UI-1720): a new key is a new placeholder, so that nothing the window still reports of
  // the last key's page reaches this one, nor anything the handle asks the other way.
  // (React's state, not a ref: a render React throws away changes nothing.)
  const [binding, setBinding] = useState({ key: instanceKey, count: 0 });
  let bound = binding;
  if (binding.key !== instanceKey) {
    bound = { key: instanceKey, count: binding.count + 1 };
    setBinding(bound);
  }
  const id = bound.count === 0 ? own : `${own}${bound.count}`;
  const checked = viewUrl(url, native, popup);
  const [reloads, setReloads] = useState(0);
  // The latest callbacks, so that a new function each render neither re-adds the listeners nor misses an event.
  const callbacks = useRef({ onNavigate, onLoad, onMessage, onOpenWindow, onClose, onFocusChange, onShortcut });
  useLayoutEffect(() => {
    callbacks.current = { onNavigate, onLoad, onMessage, onOpenWindow, onClose, onFocusChange, onShortcut };
  });
  // The frame, and whether it has the keyboard focus as last reported (UI-688).
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const frameFocused = useRef(false);
  const checkFrameFocus = useCallback(() => {
    const focused = frameRef.current !== null && document.activeElement === frameRef.current;
    if (focused !== frameFocused.current) {
      frameFocused.current = focused;
      callbacks.current.onFocusChange?.(focused);
    }
  }, []);
  useImperativeHandle(
    ref,
    () => ({
      native,
      reload: () => (native ? command(id, "reload") : setReloads((count) => count + 1)),
      back: () => {
        if (native) {
          command(id, "back");
        }
      },
      forward: () => {
        if (native) {
          command(id, "forward");
        }
      },
      focus: () => {
        if (native) {
          command(id, "focus");
          return;
        }
        frameRef.current?.focus();
        frameRef.current?.contentWindow?.focus();
        checkFrameFocus();
      },
      blur: () => {
        if (native) {
          command(id, "blur");
          return;
        }
        if (frameRef.current !== null && document.activeElement === frameRef.current) {
          frameRef.current.blur();
          globalThis.focus?.();
        }
        checkFrameFocus();
      },
      post: (data: unknown) => {
        if (native) {
          post(id, data);
          return;
        }
        frameRef.current?.contentWindow?.postMessage(data, "*");
      },
      find: async (text: string, options?: WebViewFindOptions) => {
        if (!native) return null;
        const found = await ask(id, "find", text, options ?? {});
        if (typeof found !== "object" || found === null) return null;
        const matches: unknown = Reflect.get(found, "matches");
        const active: unknown = Reflect.get(found, "active");
        return typeof matches === "number" && typeof active === "number" ? { matches, active } : null;
      },
      stopFind: () => {
        if (native) command(id, "stopFind");
      },
      insertCSS: async (css: string) => {
        if (native) await ask(id, "insertCSS", css);
      },
      close: () => {
        if (native) closeKept(id);
      },
    }),
    [native, id, checkFrameFocus],
  );
  // The placeholder's listeners, from its mount to its unmount: the window's script dispatches its view's events there.
  // What the listeners last heard of the page: a hidden view's (React's `Activity`) are away, and on their return
  // they catch up from what the window kept on the placeholder (UI-1723, UI-1724).
  // Per placeholder (a new key's has heard nothing yet), the current one's as of the last commit.
  const placeholderId = useRef(id);
  useLayoutEffect(() => {
    placeholderId.current = id;
  });
  const heardOf = useRef(new Map<string, { seq: number; closed: boolean }>());
  const heard = useCallback(() => {
    const known = heardOf.current.get(placeholderId.current);
    if (known !== undefined) return known;
    const fresh = { seq: 0, closed: false };
    heardOf.current.clear();
    heardOf.current.set(placeholderId.current, fresh);
    return fresh;
  }, []);
  const listen = useCallback(
    (element: HTMLDivElement | null) => {
      if (element === null) {
        return;
      }
      // Whether an event numbered by the window is new to this WebView (a replayed one may come again live, or not).
      const fresh = (event: Event): boolean => {
        const detail: unknown = event instanceof CustomEvent ? event.detail : undefined;
        const seq: unknown = typeof detail === "object" && detail !== null ? Reflect.get(detail, "seq") : undefined;
        if (typeof seq !== "number") return true;
        if (seq <= heard().seq) return false;
        heard().seq = seq;
        return true;
      };
      const navigated = (event: Event) => {
        const location = locationOf(event);
        if (location !== undefined && fresh(event)) {
          callbacks.current.onNavigate?.(location);
        }
      };
      const loaded = (event: Event) => {
        if (fresh(event)) callbacks.current.onLoad?.();
      };
      const message = (event: Event) => {
        if (event instanceof CustomEvent && typeof event.detail === "object" && event.detail !== null) {
          callbacks.current.onMessage?.(Reflect.get(event.detail, "data"));
        }
      };
      const opened = (event: Event) => {
        const request = windowRequestOf(event);
        if (request !== undefined) {
          callbacks.current.onOpenWindow?.(request);
        }
      };
      const closed = () => {
        heard().closed = true;
        callbacks.current.onClose?.();
      };
      const focused = (event: Event) => {
        const detail: unknown = event instanceof CustomEvent ? event.detail : undefined;
        const value: unknown =
          typeof detail === "object" && detail !== null ? Reflect.get(detail, "focused") : undefined;
        if (typeof value === "boolean") {
          callbacks.current.onFocusChange?.(value);
        }
      };
      element.addEventListener("omfp-web-view-navigate", navigated);
      element.addEventListener("omfp-web-view-load", loaded);
      element.addEventListener("omfp-web-view-message", message);
      element.addEventListener("omfp-web-view-open", opened);
      element.addEventListener("omfp-web-view-focus", focused);
      const shortcut = (event: Event) => {
        const id: unknown = event instanceof CustomEvent ? event.detail : undefined;
        if (typeof id === "string") callbacks.current.onShortcut?.(id);
      };
      element.addEventListener("omfp-web-view-shortcut", shortcut);
      element.addEventListener("omfp-web-view-close", closed);
      // After the commit, once the callbacks are this render's.
      queueMicrotask(() => {
        if (!element.isConnected) return;
        let events: unknown;
        try {
          events = JSON.parse(element.dataset.omfpWebViewEvents ?? "[]");
        } catch {
          events = [];
        }
        for (const recorded of Array.isArray(events) ? events : []) {
          const seq: unknown = Reflect.get(Object(recorded), "seq");
          if (typeof seq !== "number" || seq <= heard().seq) continue;
          const kind: unknown = Reflect.get(Object(recorded), "kind");
          const detail = { ...Object(Reflect.get(Object(recorded), "detail")), seq };
          if (kind === "navigate") navigated(new CustomEvent("omfp-web-view-navigate", { detail }));
          else if (kind === "load") loaded(new CustomEvent("omfp-web-view-load", { detail }));
        }
        if (element.dataset.omfpWebViewClosed !== undefined && !heard().closed) closed();
      });
      return () => {
        element.removeEventListener("omfp-web-view-navigate", navigated);
        element.removeEventListener("omfp-web-view-load", loaded);
        element.removeEventListener("omfp-web-view-message", message);
        element.removeEventListener("omfp-web-view-open", opened);
        element.removeEventListener("omfp-web-view-focus", focused);
        element.removeEventListener("omfp-web-view-close", closed);
        element.removeEventListener("omfp-web-view-shortcut", shortcut);
      };
    },
    [heard],
  );
  // A frame's messages: those its own page posted to the window (UI-687). Its focus: the window loses it when the
  // frame takes it, and the frame is then the active element (only once the move settled, in some engines); the
  // window or one of its elements takes it back (UI-688).
  const listenFrame = useCallback(
    (frame: HTMLIFrameElement | null) => {
      frameRef.current = frame;
      if (frame === null) {
        return;
      }
      const received = (event: MessageEvent) => {
        if (event.source !== null && event.source === frame.contentWindow) {
          callbacks.current.onMessage?.(event.data);
        }
      };
      let settling: ReturnType<typeof setTimeout> | undefined;
      const left = () => {
        clearTimeout(settling);
        settling = setTimeout(checkFrameFocus, 0);
      };
      globalThis.addEventListener("message", received);
      globalThis.addEventListener("blur", left);
      globalThis.addEventListener("focus", checkFrameFocus);
      document.addEventListener("focusin", checkFrameFocus);
      return () => {
        clearTimeout(settling);
        globalThis.removeEventListener("message", received);
        globalThis.removeEventListener("blur", left);
        globalThis.removeEventListener("focus", checkFrameFocus);
        document.removeEventListener("focusin", checkFrameFocus);
        // A reload replaces the frame: the new one does not have the focus.
        if (frameRef.current === frame) {
          frameRef.current = null;
          checkFrameFocus();
        }
      };
    },
    [checkFrameFocus],
  );
  if (!checked.ok) {
    return (
      <EmptyState
        data-testid="web-view-refused"
        {...props}
        icon="globe"
        title={words[REFUSAL_TITLE[checked.reason]]}
        className={cx("omfp-web-view__refused", className)}
        data-reason={checked.reason}
      >
        {words.refusedUrlHint}
      </EmptyState>
    );
  }
  const name = title ?? (new URL(checked.href).host || checked.href);
  if (native) {
    return (
      <div
        data-testid="web-view-native"
        {...props}
        ref={listen}
        className={cx("omfp-web-view omfp-web-view--native", className)}
        role="document"
        aria-label={name}
        data-omfp-web-view={id}
        data-url={checked.href}
        data-popup={popup}
        data-instance-key={instanceKey === "" ? undefined : instanceKey}
        data-shortcuts={onShortcut !== undefined && shortcuts?.length ? JSON.stringify(shortcuts) : undefined}
        data-setup={JSON.stringify({
          scripts: scripts ?? [],
          channel: onMessage !== undefined,
          windows: onOpenWindow !== undefined,
        })}
      />
    );
  }
  return (
    <iframe
      data-testid="web-frame-frame"
      {...props}
      key={reloads}
      ref={listenFrame}
      className={cx("omfp-web-view", className)}
      src={checked.href}
      title={name}
      sandbox={WEB_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
      onLoad={() => callbacks.current.onLoad?.()}
    />
  );
}
