// The preload of omfp's window (sandboxed, context-isolated, CommonJS as sandboxed preloads must be). On the daemon's
// own top-level page only (the main process answers `omfp:bridge` with null anywhere else, DMN-182) it gives the page,
// before its own scripts:
//
// - `window.__omfpWebViews` (UI-682): the kit's `WebView` then draws a `[data-omfp-web-view]` placeholder, and this
//   bridge puts a `<webview>` in it, composited into omfp's page so that omfp's UI draws over it. A placeholder adopting
//   a page's new window (UI-698, `data-popup`) gets the popup's native view instead, placed by the main process over
//   the part of the placeholder that shows and hidden behind a live mirror of itself while something covers it. A
//   placeholder with `data-instance-key` (UI-1720) takes the native view the main process keeps under that key for
//   every window instead: the window showing it moves it there, the others show a live mirror of its page (UI-1722);
// - `window.omfpGuestMedia` (UI-1708): the app's media prompt, never relayed through a guest;
// - `window.omfpOwnMenus` (UI-1005), `window.omfpEdit(action)` (UI-1006) and `window.omfpOpenExternal(url)` (UI-380);
// - the system accent as `--omfp-system-accent` (UI-512, macOS);
// - `window.omfpDesktop` (UI-1232): `{ host, pid, title }` of the native window, which the page reports (PRT-460);
//   the shell retitles the window after the page's `<title>` (UI-1231), and then `omfp-desktop-changed` on `window`
//   tells the page to read it again;
// - the page zoom keys and Ctrl+wheel (UI-281, UI-283) the page left alone.
//
// The functions reaching the main process are arguments of `bridge` (contextBridge proxies them): widget code in the
// page never gets them.
const { contextBridge, ipcRenderer } = require("electron");

const config = ipcRenderer.sendSync("omfp:bridge");
if (config) {
  contextBridge.executeInMainWorld({
    func: bridge,
    args: [
      config,
      (json) => ipcRenderer.send("omfp:views", json),
      (id, guestId, setup) => ipcRenderer.invoke("omfp:bind", id, guestId, setup),
      (id, token) => ipcRenderer.invoke("omfp:adopt", id, token),
      (id, key, setup, url, popup) => ipcRenderer.invoke("omfp:keep", id, key, setup, url, popup),
      (action) => ipcRenderer.invoke("omfp:edit", action),
      (url) => ipcRenderer.send("omfp:open-external", String(url)),
      (listener) => ipcRenderer.on("omfp:desktop", (_event, desktop) => listener(desktop)),
      (listener) => {
        ipcRenderer.on("omfp:shortcut", (_event, ...args) => listener(...args));
      },
      (listener) => {
        ipcRenderer.on("omfp:media-prompt", (_event, prompt) => listener(prompt));
      },
      (ready) => ipcRenderer.send("omfp:media-ready", ready),
      (id, allowed, remember) => {
        if ((allowed || remember) && (!navigator.userActivation.isActive || document.fullscreenElement)) return false;
        ipcRenderer.send("omfp:media-answer", id, allowed, remember);
        return true;
      },
    ],
  });
  zoomKeys();
  // Only the isolated preload of the authenticated top page reports the active import (UI-1728).
  // Observe the panel itself, not DOM traffic from every streaming message.
  let panel;
  const report = () => {
    const active = panel?.isConnected && !panel.inert;
    ipcRenderer.send("omfp:remote-panel", active ? panel.src : null, active ? panel.dataset.omfpRemote : null);
    if (!active && !panel?.isConnected) observer.disconnect();
  };
  const observer = new MutationObserver(report);
  document.addEventListener(
    "load",
    (event) => {
      const frame = event.target;
      if (!(frame instanceof HTMLIFrameElement) || !frame.matches(".omfp-frame__main > iframe[data-omfp-remote]"))
        return;
      observer.disconnect();
      panel = frame;
      observer.observe(frame, { attributes: true, attributeFilter: ["inert", "src"] });
      observer.observe(frame.parentElement, { childList: true });
      observer.observe(frame.parentElement.parentElement, { childList: true });
      report();
    },
    true,
  );
}

/** Ctrl+= / Ctrl++ / Ctrl+- / Ctrl+0 and Ctrl+wheel, unless the page took them first. */
function zoomKeys() {
  const STEPS = { "=": "in", "+": "in", "-": "out", 0: "reset" };
  window.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey) return;
    const step = STEPS[event.key];
    if (step === undefined) return;
    event.preventDefault();
    ipcRenderer.send("omfp:zoom", step);
  });
  // A wheel notch is 100 pixels of deltaY in Chromium; a touchpad's shares add up to a step, a turn the other way
  // starts again.
  let shares = 0;
  window.addEventListener(
    "wheel",
    (event) => {
      if (event.defaultPrevented || !event.ctrlKey) return;
      event.preventDefault();
      if (Math.sign(event.deltaY) !== Math.sign(shares)) shares = 0;
      shares += event.deltaY;
      if (Math.abs(shares) < 100) return;
      shares = 0;
      ipcRenderer.send("omfp:zoom", event.deltaY < 0 ? "in" : "out");
    },
    { passive: false },
  );
}

/** Runs in omfp's page (its own world). */
function bridge(
  config,
  send,
  bind,
  adopt,
  keep,
  edit,
  openExternal,
  onDesktop,
  onShortcut,
  onMedia,
  mediaReady,
  mediaAnswer,
) {
  if (window.top !== window || window.__omfpWebViews) return;
  Object.defineProperty(window, "omfpOwnMenus", { value: true });
  Object.defineProperty(window, "omfpEdit", {
    value: (action) => navigator.userActivation.isActive && edit(action),
  });
  Object.defineProperty(window, "omfpOpenExternal", { value: (url) => openExternal(String(url)) });
  if (config.desktop) {
    let desktop = Object.freeze({ ...config.desktop });
    Object.defineProperty(window, "omfpDesktop", { get: () => desktop });
    onDesktop((next) => {
      desktop = Object.freeze({ ...next });
      window.dispatchEvent(new Event("omfp-desktop-changed"));
    });
  }
  if (typeof config.accent === "string") {
    const accent = () => document.documentElement?.style.setProperty("--omfp-system-accent", config.accent);
    if (document.documentElement) accent();
    else document.addEventListener("readystatechange", accent, { once: true });
  }

  let mediaPrompt = null;
  const mediaListeners = new Set();
  onMedia((prompt) => {
    mediaPrompt = prompt;
    for (const listener of mediaListeners) listener(prompt);
  });
  Object.defineProperty(window, "omfpGuestMedia", {
    value: Object.freeze({
      subscribe(listener) {
        mediaListeners.add(listener);
        if (mediaListeners.size === 1) mediaReady(true);
        listener(mediaPrompt);
        return () => {
          mediaListeners.delete(listener);
          if (mediaListeners.size === 0) {
            mediaPrompt = null;
            mediaReady(false);
          }
        };
      },
      answer(id, allowed, remember) {
        return (
          mediaPrompt?.id === id &&
          typeof allowed === "boolean" &&
          typeof remember === "boolean" &&
          mediaAnswer(id, allowed, remember)
        );
      },
    }),
  });

  const SELECTOR = "[data-omfp-web-view]";
  const NO_SETUP = '{"scripts":[],"channel":false,"windows":false}';
  const MAX_MESSAGE = 1 << 20;

  function placeholder(id) {
    for (const element of document.querySelectorAll(SELECTOR)) {
      if (element.dataset.omfpWebView === id) return element;
    }
    return null;
  }
  // The last navigations and loads of a placeholder, in order, numbered: a WebView whose listeners were away (a hidden
  // view) replays those it missed when they are back (UI-1723).
  // Numbered across the window, ever higher: a placeholder that takes another view never repeats a number.
  const RECORDED = 50;
  let recorded = 0;
  function record(id, kind, detail) {
    const element = placeholder(id);
    if (element === null) return undefined;
    recorded += 1;
    const seq = recorded;
    let events;
    try {
      events = JSON.parse(element.dataset.omfpWebViewEvents ?? "[]");
    } catch {
      events = [];
    }
    events.push({ seq, kind, detail });
    element.dataset.omfpWebViewEvents = JSON.stringify(events.slice(-RECORDED));
    return seq;
  }
  const dispatch = (id, type, detail) =>
    placeholder(id)?.dispatchEvent(new CustomEvent(type, { detail, bubbles: type === "omfp-web-view-menu" }));

  // What the window reports to a widget's `WebView`.
  const reports = {
    menu: (id, detail) => dispatch(id, "omfp-web-view-menu", detail),
    focused: (id, focused) => dispatch(id, "omfp-web-view-focus", { focused }),
    navigated(id, url, canGoBack, canGoForward) {
      const detail = { url, canGoBack, canGoForward };
      dispatch(id, "omfp-web-view-navigate", { ...detail, seq: record(id, "navigate", detail) });
    },
    loaded: (id) => dispatch(id, "omfp-web-view-load", { seq: record(id, "load", null) }),
    opened: (id, url, userGesture, popup) =>
      dispatch(
        id,
        "omfp-web-view-open",
        typeof popup === "string" ? { url, userGesture, popup } : { url, userGesture },
      ),
    closed(id, guestId) {
      // A native view's page is gone: its slot shows nothing more, what it awaited gets nothing. `guestId`: the page,
      // which a report still on its way may name after its placeholder took another (a new key, UI-1720).
      const slot = slots.get(id);
      if (typeof guestId === "number" && slot?.guestId !== guestId) return;
      if (slot?.kind === "view") {
        for (const waiting of slot.finds.values()) waiting(null);
        stopMirror(id);
        slots.set(id, { kind: "gone", element: slot.element, popup: slot.popup, key: slot.key, setup: slot.setup });
      }
      const element = placeholder(id);
      if (element !== null) element.dataset.omfpWebViewClosed = "";
      dispatch(id, "omfp-web-view-close");
    },
    // The main process's answer to `key` of a native view's `find` or `insertCSS`.
    answered(id, key, value) {
      const done = slots.get(id)?.finds?.get(key);
      if (done === undefined) return;
      slots.get(id).finds.delete(key);
      done(value);
    },
    message(id, json) {
      let data;
      try {
        data = JSON.parse(json);
      } catch {
        return;
      }
      dispatch(id, "omfp-web-view-message", { data });
    },
  };

  // Placeholder id → { kind: "webview", element, webview, setup, requested, ready, finds } (`requested`: the last
  //   `data-url` it loaded, not where its page went since) | { kind: "view", element, popup, key, requested, finds }
  //   (from the adoption's start; `key`: a kept page's, UI-1720) | { kind: "gone", ... }; `finds`: the answers awaited.
  const slots = new Map();
  // Placeholders whose kept page the widget closed before the main process answered for it.
  const closing = new Set();

  // UI-1610: clip and magnify the guest's composited surface without changing its layout viewport.
  const clamp = (value, limit) => Math.min(Math.max(0, value), limit);
  function magnifier(clip, webview) {
    let scale = 1;
    let x = 0;
    let y = 0;
    const apply = () => {
      const right = clip.clientWidth * (scale - 1);
      const bottom = clip.clientHeight * (scale - 1);
      x = clamp(x, right);
      y = clamp(y, bottom);
      webview.style.transform = scale === 1 ? "" : `translate(${-x}px, ${-y}px) scale(${scale})`;
      webview.send("omfp:zoom-pan", scale === 1 ? null : { left: x, right: right - x, top: y, bottom: bottom - y });
    };
    const resize = new ResizeObserver(() => {
      if (scale > 1) apply();
    });
    resize.observe(clip);
    return {
      input(kind, a, b, c) {
        if (kind === "pinch" && [a, b, c].every(Number.isFinite)) {
          // Chromium encodes pinch as -100 * log(scale). The DOM cannot distinguish a real Ctrl+wheel notch,
          // so bound the change per event. The guest coordinates are in the unscaled layout viewport.
          const limit = Math.log(1.2);
          const step = Math.max(-limit, Math.min(limit, -a / 100));
          const next = Math.min(3, Math.max(1, scale * Math.exp(step)));
          x += b * (next - scale);
          y += c * (next - scale);
          scale = next;
        } else if (kind === "pan" && scale > 1 && [a, b].every(Number.isFinite)) {
          x += a;
          y += b;
        } else return;
        apply();
      },
      reset() {
        if (scale === 1) return;
        scale = 1;
        apply();
      },
      dispose() {
        resize.disconnect();
      },
    };
  }

  const makeWebview = (id, element, setupText) => {
    let setup;
    try {
      setup = JSON.parse(setupText);
    } catch {
      setup = JSON.parse(NO_SETUP);
    }
    const webview = document.createElement("webview");
    webview.setAttribute("partition", "persist:omfp-web");
    webview.setAttribute("allowpopups", "");
    webview.style.cssText = "position:absolute;inset:0;width:100%;height:100%;border:0;transform-origin:0 0";
    const clip = document.createElement("div");
    clip.style.cssText = "position:absolute;inset:0;overflow:clip";
    const zoom = magnifier(clip, webview);
    const slot = {
      kind: "webview",
      element,
      webview,
      clip,
      zoom,
      setup: setupText,
      requested: "",
      ready: false,
      finds: new Map(),
    };
    const live = (listener) => (event) => slot.ready && listener(event);
    // Bound to its placeholder (its scripts, channel and new windows) on about:blank, before it loads the widget's
    // page; that first entry is then dropped from its history.
    webview.addEventListener(
      "dom-ready",
      async () => {
        const guestId = webview.getWebContentsId();
        if (!(await bind(id, guestId, setup))) return;
        slot.guestId = guestId;
        slot.ready = true;
        slot.requested = element.dataset.url ?? "about:blank";
        // A failed load shows in the page itself (or was superseded by a newer one).
        webview.loadURL(slot.requested).catch(() => {});
      },
      { once: true },
    );
    const navigated = (url) => reports.navigated(id, url, webview.canGoBack(), webview.canGoForward());
    let first = true;
    webview.addEventListener(
      "did-navigate",
      live((event) => {
        if (first) webview.clearHistory();
        first = false;
        zoom.reset();
        navigated(event.url);
      }),
    );
    webview.addEventListener(
      "did-navigate-in-page",
      live((event) => {
        if (event.isMainFrame) navigated(event.url);
      }),
    );
    // about:blank may finish loading after the binding: only the loads of the pages from the first navigation on count.
    webview.addEventListener(
      "did-finish-load",
      live(() => {
        if (!first) reports.loaded(id);
      }),
    );
    webview.addEventListener("ipc-message", (event) => {
      const json = event.args[0];
      if (event.channel === "omfp:post" && typeof json === "string" && json.length <= MAX_MESSAGE) {
        reports.message(id, json);
      } else if (event.channel === "omfp:zoom-input" && slot.ready) {
        zoom.input(...event.args);
      }
    });
    webview.addEventListener("found-in-page", (event) => {
      const waiting = slot.finds.get(event.result.requestId);
      if (waiting === undefined || !event.result.finalUpdate) return;
      slot.finds.delete(event.result.requestId);
      waiting({ matches: event.result.matches, active: event.result.activeMatchOrdinal });
    });
    const focusChanged = (focused) => {
      if (element.dataset.shortcuts !== undefined) publishViews();
      reports.focused(id, focused);
    };
    webview.addEventListener("focus", () => focusChanged(true));
    webview.addEventListener("blur", () => focusChanged(false));
    webview.addEventListener("close", () => reports.closed(id));
    webview.addEventListener("context-menu", (event) => {
      const box = element.getBoundingClientRect();
      const params = event.params;
      reports.menu(id, {
        x: box.left + params.x,
        y: box.top + params.y,
        link: params.linkURL || undefined,
        image: params.mediaType === "image" ? params.srcURL : undefined,
        editable: params.isEditable,
        selection: params.selectionText !== "",
        canGoBack: webview.canGoBack(),
        canGoForward: webview.canGoForward(),
      });
    });
    webview.src = "about:blank";
    clip.append(webview);
    element.append(clip);
    return slot;
  };

  const drop = (id) => {
    const slot = slots.get(id);
    if (slot?.kind === "webview") {
      slot.zoom.dispose();
      slot.clip.remove();
    }
    // A page's popup goes with its placeholder (UI-698), adopted or being adopted (the adoption is answered first).
    if (slot?.kind === "view") send(JSON.stringify({ id, dispose: true }));
    for (const waiting of slot?.finds?.values() ?? []) waiting(null);
    stopMirror(id);
    fullscreen.delete(id);
    // Its still too, and what it said of its page: the element may stay for another key.
    slot?.element?.querySelector(":scope > img[data-omfp-web-view-capture]")?.remove();
    if (slot?.element) {
      delete slot.element.dataset.omfpWebViewEvents;
      delete slot.element.dataset.omfpWebViewClosed;
    }
    slots.delete(id);
  };

  const sync = () => {
    const present = new Set();
    for (const element of document.querySelectorAll(SELECTOR)) {
      const id = element.dataset.omfpWebView;
      const setup = element.dataset.setup ?? NO_SETUP;
      const popup = element.dataset.popup;
      const key = element.dataset.instanceKey;
      present.add(id);
      let slot = slots.get(id);
      // A new element, a new key, a new setup (scripts, channel, new windows) or a new popup token makes a new view
      // (every slot keeps the token it was made for as `popup`, and the setup as `setup`); a kept page keeps its view
      // whatever its setup and token (UI-1723).
      if (
        slot !== undefined &&
        (slot.element !== element ||
          slot.key !== key ||
          (key === undefined && (slot.popup !== popup || slot.setup !== setup)))
      ) {
        drop(id);
        slot = undefined;
      }
      if (slot === undefined && key !== undefined) {
        if (closing.delete(id)) {
          // Closed by its widget before it was taken in: its page went (by key) and it makes none (UI-1724).
          slots.set(id, { kind: "gone", element, popup, key, setup });
          reports.closed(id);
          continue;
        }
        // UI-1720: the page kept under the key, a view at once like an adopted popup's (the main process answers
        // whether there is one to show).
        slot = {
          kind: "view",
          element,
          popup,
          key,
          setup,
          requested: element.dataset.url ?? "about:blank",
          finds: new Map(),
        };
        const keeping = slot;
        slots.set(id, slot);
        keep(id, key, setup, slot.requested, popup).then((guestId) => {
          if (slots.get(id) !== keeping) return;
          if (typeof guestId === "number") {
            keeping.guestId = guestId;
            last = "";
            return;
          }
          for (const waiting of keeping.finds.values()) waiting(null);
          slots.set(id, { kind: "gone", element, popup, key, setup });
          if (guestId === "closed") reports.closed(id);
        });
        continue;
      }
      if (slot?.kind === "view" && slot.key !== undefined && slot.setup !== setup) {
        slot.setup = setup;
        send(JSON.stringify({ id, setup }));
      }
      if (slot === undefined && popup !== undefined) {
        // UI-698: the page's new window waiting under this token, if it still does. The slot is a view at once: what
        // the main process reports of the popup (its page, its load, its held posts) may come before the answer, and the
        // widget's replies to it must reach it. `requested`: the `data-url` it was adopted on, which loads nothing.
        slot = {
          kind: "view",
          element,
          popup,
          setup,
          requested: element.dataset.url ?? "about:blank",
          finds: new Map(),
        };
        const adopting = slot;
        slots.set(id, slot);
        adopt(id, popup).then((guestId) => {
          if (slots.get(id) !== adopting) return;
          if (typeof guestId === "number") {
            adopting.guestId = guestId;
            // A new view in the place of the last one: placed anew even where the slot did not move.
            last = "";
            return;
          }
          for (const waiting of adopting.finds.values()) waiting(null);
          if ((element.dataset.url ?? "about:blank") === "about:blank") {
            slots.set(id, { kind: "gone", element, popup, setup });
            reports.closed(id);
          } else {
            slots.set(id, Object.assign(makeWebview(id, element, setup), { popup }));
          }
        });
        continue;
      }
      if (slot === undefined) {
        slot = makeWebview(id, element, setup);
        slots.set(id, slot);
      }
      // A new `data-url` loads, unless the page is there already (a widget following its page's navigations); the page
      // going elsewhere by itself leaves `requested` as it was, so the rest of the page changing loads nothing.
      const url = element.dataset.url ?? "about:blank";
      if (slot.kind === "webview" && slot.ready && url !== slot.requested) {
        slot.requested = url;
        // A failed load shows in the page itself (or was superseded by a newer one).
        if (url !== slot.webview.getURL()) slot.webview.loadURL(url).catch(() => {});
      } else if (slot.kind === "view" && url !== slot.requested) {
        // An adopted popup goes there too (the main process loads it unless its page is there already). A kept page
        // loads only from its owner: where this placeholder is now goes first, as the render that changed the URL may
        // have shown it in the focused window (UI-1723).
        slot.requested = url;
        if (slot.key !== undefined) publishViews();
        send(JSON.stringify({ id, load: url }));
      }
    }
    for (const id of [...slots.keys()]) if (!present.has(id)) drop(id);
    // A close asked of a placeholder that went before it was taken in: nothing more to do for it.
    for (const id of [...closing]) if (!present.has(id)) closing.delete(id);
  };
  const observe = () => {
    new MutationObserver(sync).observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-url", "data-setup", "data-popup", "data-instance-key", "data-omfp-web-view"],
    });
    sync();
  };
  if (document.documentElement) observe();
  else document.addEventListener("readystatechange", observe, { once: true });

  // ---- native views (popups, UI-698; kept pages, UI-1720): placed by the main process, mirrored while covered ----
  const GRID = 5;
  const INSET = 2;
  const FRAME = ".omfp-floating-widget, .omfp-floating-file";
  const EDGE = ".omfp-splitter";
  let last = "";

  /** The part of `element` that shows: cut by the viewport and every clipping ancestor. */
  function shown(element) {
    const box = element.getBoundingClientRect();
    let left = Math.max(box.left, 0);
    let top = Math.max(box.top, 0);
    let right = Math.min(box.right, window.innerWidth);
    let bottom = Math.min(box.bottom, window.innerHeight);
    for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const clip = parent.getBoundingClientRect();
      const clipLeft = clip.left + parent.clientLeft;
      const clipTop = clip.top + parent.clientTop;
      left = Math.max(left, clipLeft);
      top = Math.max(top, clipTop);
      right = Math.min(right, clipLeft + parent.clientWidth);
      bottom = Math.min(bottom, clipTop + parent.clientHeight);
    }
    return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  }

  /** Whether anything of the page lies on top of `rect` of `element`: a grid of samples. */
  function covered(element, rect) {
    // Only the placeholder itself and its panel's resize handle: a sibling inside the same floating panel (a widget's
    // own overlay) covers it like anything else (UI-1722).
    const floating = element.closest(FRAME);
    // At least a 5 × 5 grid, and a sample every 40 px or so (up to 24 × 24): a small overlay counts too.
    const rows = Math.min(24, Math.max(GRID, Math.ceil(rect.height / 40) + 1));
    const columns = Math.min(24, Math.max(GRID, Math.ceil(rect.width / 40) + 1));
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        const x = rect.left + INSET + ((rect.width - 2 * INSET) * column) / (columns - 1);
        const y = rect.top + INSET + ((rect.height - 2 * INSET) * row) / (rows - 1);
        const top = document.elementFromPoint(x, y);
        if (top === null || element.contains(top) || top.closest(EDGE) !== null) continue;
        // The small resize handle sits over its own panel's corner; it covers neither the page nor its keyboard focus.
        if (floating !== null && top.closest(".omfp-floating-file__resize")?.closest(FRAME) === floating) continue;
        return true;
      }
    }
    return false;
  }

  // Native pages in fullscreen, which fill the window rather than their slot (UI-1725): any of omfp's dialogs or menus
  // anywhere covers them.
  const fullscreen = new Set();
  const OVERLAY = '[role="dialog"], [role="alertdialog"], [role="menu"]';
  function overlaid(element) {
    for (const overlay of document.querySelectorAll(OVERLAY)) {
      if (element.contains(overlay) || overlay.contains(element)) continue;
      if (overlay.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return true;
    }
    return false;
  }

  function isVisible(element, rect) {
    return (
      rect.width > 2 * INSET &&
      rect.height > 2 * INSET &&
      element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    );
  }

  function canTakeShortcut(slot, rect) {
    const { element } = slot;
    return (
      document.visibilityState === "visible" &&
      element.isConnected &&
      element.closest("[inert]") === null &&
      isVisible(element, rect) &&
      !covered(element, rect)
    );
  }

  onShortcut((id, guestId, setup, shortcut) => {
    const slot = slots.get(id);
    // Input and rendering are asynchronous. Recheck that the same guest, registration and visible owner remain.
    if (slot === undefined || slot.guestId !== guestId || slot.element.dataset.shortcuts !== setup) return;
    if (slot.kind === "webview" && document.activeElement !== slot.webview) return;
    if (canTakeShortcut(slot, shown(slot.element))) {
      slot.element.dispatchEvent(new CustomEvent("omfp-web-view-shortcut", { detail: shortcut }));
    }
  });

  function publishViews() {
    const views = [];
    const shortcuts = [];
    for (const [id, slot] of slots) {
      const focused = slot.kind !== "webview" || document.activeElement === slot.webview;
      const setup = focused && slot.guestId !== undefined ? slot.element.dataset.shortcuts : undefined;
      if (slot.kind !== "view" && setup === undefined) continue;
      const rect = shown(slot.element);
      if (setup !== undefined && canTakeShortcut(slot, rect)) {
        shortcuts.push({ id, guestId: slot.guestId, setup });
      }
      if (slot.kind !== "view") continue;
      const visible = isVisible(slot.element, rect);
      // A covered view's capture follows its slot as the window changes.
      const running = mirrors.get(id);
      if (running?.owner) running.place(ownerPlace(slot.element));
      views.push({
        id,
        x: rect.left,
        y: rect.top,
        w: rect.width,
        h: rect.height,
        visible,
        covered: visible && (covered(slot.element, rect) || (fullscreen.has(id) && overlaid(slot.element))),
      });
    }
    const json = JSON.stringify({ slots: views, shortcuts });
    if (json !== last) {
      last = json;
      send(json);
    }
  }
  // A kept view can be hidden without detaching its guest. Exit the embedder's HTML fullscreen so Electron
  // exits the guest too and restores the native window's previous mode (UI-1614).
  let exitingFullscreen = false;
  function exitHiddenFullscreen() {
    const webview = document.fullscreenElement;
    const element = webview?.closest(SELECTOR);
    if (exitingFullscreen || element == null || slots.get(element.dataset.omfpWebView)?.webview !== webview) return;
    if (element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return;
    exitingFullscreen = true;
    document
      .exitFullscreen()
      .catch(() => {})
      .finally(() => {
        exitingFullscreen = false;
      });
  }

  function report() {
    exitHiddenFullscreen();
    publishViews();
    requestAnimationFrame(report);
  }
  requestAnimationFrame(report);
  // A native page filling the window in fullscreen can leave omfp's page without frames (Chromium deems it occluded):
  // its views are still followed, a few times a second (only changes are sent).
  setInterval(() => {
    if (slots.size > 0) publishViews();
  }, 250);

  const isView = (id) => slots.get(id)?.kind === "view";
  const withWebview = (id, act) => {
    const slot = slots.get(id);
    if (slot?.kind === "webview" && slot.ready) return act(slot.webview, slot);
    return undefined;
  };
  // A native view's `find` or `insertCSS`, which the main process answers under `key` (`answered`); its placeholder
  // going answers it with nothing (`drop`).
  let nextKey = 0;
  const askView = (id, request) => {
    nextKey += 1;
    const key = nextKey;
    const answer = new Promise((done) => slots.get(id).finds.set(key, done));
    send(JSON.stringify({ id, key, ...request }));
    return answer;
  };

  // Live mirrors of native views' pages (UI-1722), by placeholder: a muted `<video>` of the page's tab capture.
  const mirrors = new Map();
  /** Where a covered view's capture goes: over the part of its placeholder that shows, as the view did. */
  function ownerPlace(element) {
    const box = element.getBoundingClientRect();
    const rect = shown(element);
    return `left:${rect.left - box.left}px;top:${rect.top - box.top}px;width:${rect.width}px;height:${rect.height}px;object-fit:cover;object-position:left top`;
  }
  function startMirror(id, element, mirror, place, captured, owner) {
    const running = mirrors.get(id);
    if (running !== undefined) {
      running.place(place);
      send(JSON.stringify({ mirrorSettled: id, used: false, failed: false }));
      return;
    }
    const entry = { stream: null, video: null, stopped: false, owner, place: () => {} };
    mirrors.set(id, entry);
    const scale = window.devicePixelRatio || 1;
    const size = (value) => Math.max(16, Math.min(4096, Math.round((Number(value) || 0) * scale)));
    // `used`: it asked for the capture (and used up its grant); `failed`: the main process may try again.
    const settled = (used, failed) => send(JSON.stringify({ mirrorSettled: id, used, failed }));
    const failed = (used) => {
      settled(used, true);
      // No mirror: the still stays.
      if (mirrors.get(id) === entry) mirrors.delete(id);
      captured();
    };
    // Off a secure origin there is no capture at all: a still only.
    if (typeof navigator.mediaDevices?.getUserMedia !== "function") {
      // With no still on show either (no frame yet), the main process tries again.
      settled(false, element.querySelector(":scope > img[data-omfp-web-view-capture]") === null);
      if (mirrors.get(id) === entry) mirrors.delete(id);
      captured();
      return;
    }
    navigator.mediaDevices
      .getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: "tab",
            chromeMediaSourceId: mirror.source,
            maxWidth: size(mirror.width),
            maxHeight: size(mirror.height),
            maxFrameRate: 60,
          },
        },
      })
      .then((stream) => {
        settled(true, false);
        if (entry.stopped) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        const video = document.createElement("video");
        video.dataset.omfpWebViewMirror = "";
        video.muted = true;
        video.autoplay = true;
        video.playsInline = true;
        entry.place = (where) => {
          video.style.cssText = `position:absolute;${where};pointer-events:none;opacity:${video.dataset.live !== undefined ? 1 : 0}`;
        };
        entry.place(place);
        // A capture that ends while it shows (its page crashed, Chromium dropped it): the main process tries again.
        for (const track of stream.getTracks()) {
          track.addEventListener("ended", () => {
            if (entry.stopped) return;
            stopMirror(id);
            settled(true, true);
          });
        }
        video.srcObject = stream;
        entry.stream = stream;
        entry.video = video;
        element.append(video);
        // A capture that shows no frame in time: dropped, the main process tries again.
        const watchdog = setTimeout(() => {
          if (entry.stopped || video.dataset.live !== undefined) return;
          stopMirror(id);
          settled(true, true);
        }, 5000);
        // Over the still once it shows a frame; the still goes then.
        video.requestVideoFrameCallback(() => {
          clearTimeout(watchdog);
          if (entry.stopped) return;
          video.dataset.live = "";
          video.style.opacity = "1";
          element.querySelector(":scope > img[data-omfp-web-view-capture]")?.remove();
          captured();
          send(JSON.stringify({ mirrorLive: id }));
        });
        video.play().catch(() => {
          // It cannot play: no mirror; the main process tries again.
          if (entry.stopped) return;
          stopMirror(id);
          settled(true, true);
        });
      })
      .catch(() => failed(true));
  }
  function stopMirror(id) {
    const entry = mirrors.get(id);
    if (entry === undefined) return;
    mirrors.delete(id);
    entry.stopped = true;
    for (const track of entry.stream?.getTracks() ?? []) track.stop();
    entry.video?.remove();
  }

  window.__omfpWebViews = {
    ...reports,
    command(id, command) {
      if (isView(id)) {
        send(JSON.stringify({ id, command }));
        return;
      }
      withWebview(id, (webview) => {
        if (command === "back") webview.goBack();
        else if (command === "forward") webview.goForward();
        else if (command === "reload") webview.reload();
        else if (command === "focus") webview.focus();
        else if (command === "blur" && document.activeElement === webview) {
          webview.blur();
          window.focus();
        }
      });
    },
    close(id) {
      // By its key, right behind the request that took it in: the page goes even if this placeholder goes first.
      const slot = slots.get(id);
      if (slot?.kind === "view" && slot.key !== undefined) {
        send(JSON.stringify({ closeKey: slot.key, guestId: slot.guestId }));
        return;
      }
      // Its placeholder rendered but not taken in yet (a `close()` from the render that made it): the page there is
      // now goes, and the one taking it in makes, if any, once it does.
      const element = slot === undefined ? placeholder(id) : null;
      const key = element?.dataset.instanceKey;
      if (key === undefined) return;
      send(JSON.stringify({ closeKey: key, popup: element.dataset.popup }));
      // Every placeholder of the key rendered but not taken in yet: none of them makes a page.
      for (const element of document.querySelectorAll(SELECTOR)) {
        const other = element.dataset.omfpWebView;
        if (element.dataset.instanceKey === key && !slots.has(other)) closing.add(other);
      }
    },
    post(id, json) {
      if (typeof json !== "string" || json.length > MAX_MESSAGE) return;
      if (isView(id)) send(JSON.stringify({ id, post: json }));
      else withWebview(id, (webview) => webview.send("omfp:deliver", json));
    },
    edit(id, edit) {
      if (!["cut", "copy", "paste", "selectAll"].includes(edit)) return;
      if (isView(id)) send(JSON.stringify({ id, edit }));
      else withWebview(id, (webview) => webview[edit]());
    },
    find(id, text, options) {
      if (typeof text !== "string" || text === "") return Promise.resolve(null);
      const forward = options?.forward !== false;
      const matchCase = options?.matchCase === true;
      const next = options?.next === true;
      if (isView(id)) return askView(id, { find: { text, forward, matchCase, next } });
      const found = withWebview(id, (webview, slot) => {
        const requestId = webview.findInPage(text, { forward, matchCase, findNext: next });
        return new Promise((done) => slot.finds.set(requestId, done));
      });
      return Promise.resolve(found ?? null);
    },
    stopFind(id) {
      if (isView(id)) send(JSON.stringify({ id, stopFind: true }));
      else withWebview(id, (webview) => webview.stopFindInPage("clearSelection"));
    },
    insertCSS(id, css) {
      if (typeof css !== "string") return Promise.resolve();
      if (isView(id)) return askView(id, { css }).then(() => {});
      // Best effort, as for a view: a page that is gone or reloading takes no style.
      return Promise.resolve(withWebview(id, (webview) => webview.insertCSS(css).then(() => {}))).catch(() => {});
    },
    // A capture of a native view's page in its placeholder (S-16, UI-1722): the still `src`, then over it the live
    // `mirror` ({ source, width, height }: Chromium's tab capture of the page). Generation 0: the placeholder of a kept
    // page another one shows, which the mirror fills; else the owner's own view, covered, which hides once the page
    // shows its capture.
    freeze(id, generation, src, mirror, guestId) {
      const element = placeholder(id);
      if (element === null || (typeof guestId === "number" && slots.get(id)?.guestId !== guestId)) return;
      const place = generation === 0 ? "inset:0;width:100%;height:100%;object-fit:contain" : ownerPlace(element);
      const captured = () =>
        requestAnimationFrame(() => requestAnimationFrame(() => send(JSON.stringify({ captured: id, generation }))));
      const live = mirrors.get(id)?.video?.dataset.live !== undefined;
      if (live) captured();
      else if (typeof src === "string") {
        let capture = element.querySelector(":scope > img[data-omfp-web-view-capture]");
        if (capture === null) {
          capture = document.createElement("img");
          capture.dataset.omfpWebViewCapture = "";
          capture.alt = "";
          element.append(capture);
        }
        capture.style.cssText = `position:absolute;${place};pointer-events:none`;
        capture.src = src;
        capture.decode().then(captured, captured);
      }
      if (mirror && typeof mirror.source === "string")
        startMirror(id, element, mirror, place, captured, generation !== 0);
      const running = mirrors.get(id);
      if (running !== undefined) running.owner = generation !== 0;
      else if (typeof src !== "string" && !live) captured();
    },
    fullscreened(id, on) {
      if (on) fullscreen.add(id);
      else fullscreen.delete(id);
    },
    thaw(id, guestId) {
      if (typeof guestId === "number" && slots.get(id)?.guestId !== guestId) return;
      stopMirror(id);
      placeholder(id)?.querySelector(":scope > img[data-omfp-web-view-capture]")?.remove();
    },
  };
}
