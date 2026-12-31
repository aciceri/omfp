// What the Android app runs in omfp's own page before the page's scripts (android/README.md). It is the page's side of
// three things: what the app says about the window (`window.omfpIos`, UI-2110), where the window is (`omfpPlace`,
// UI-2112), and the embedded pages that the app draws over `[data-omfp-web-view]` placeholders (`__omfpWebViews`,
// UI-682). The app replaces __OMFP__ with its facts.
((omfp) => {
  if (window.top !== window || window.__omfpWebViews || location.origin !== omfp.origin) return;
  const native = window[omfp.native];
  if (!native) return;
  const postNative = native.postMessage.bind(native);
  const send = (payload) => postNative(JSON.stringify(payload));
  // Before anything else: whatever the app drew for the page before this one is gone.
  send({ action: "start" });

  // The page speaks to the Android app as it speaks to the iOS app, so a server that knows one knows the other.
  window.omfpIos = { keyboard: omfp.keyboard, windows: omfp.windows };
  if (!window.webkit?.messageHandlers?.omfpPlace) {
    const handlers = { omfpPlace: Object.freeze({ postMessage: (place) => send({ action: "place", place }) }) };
    window.webkit = { ...window.webkit, messageHandlers: { ...window.webkit?.messageHandlers, ...handlers } };
  }

  Object.defineProperty(window, "omfpOpenExternal", {
    value: (url) => send({ action: "openExternal", url: String(url) }),
    configurable: false,
    writable: false
  });

  // The page's colour, for what the system draws around it. A canvas reads any colour CSS can name.
  let painted = "";
  const probe = document.createElement("canvas");
  probe.width = probe.height = 1;
  function paint() {
    const root = document.body ?? document.documentElement;
    if (!root) return;
    let colour = getComputedStyle(root).backgroundColor;
    if (root === document.body && /^(transparent|rgba\(0, 0, 0, 0\))$/.test(colour)) {
      colour = getComputedStyle(document.documentElement).backgroundColor;
    }
    if (colour === painted) return;
    painted = colour;
    const context = probe.getContext("2d", { willReadFrequently: true });
    if (!context) return;
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = colour;
    context.fillRect(0, 0, 1, 1);
    const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
    if (alpha === 255) send({ action: "paint", rgb: [red, green, blue] });
  }

  const SELECTOR = "[data-omfp-web-view]";
  const NO_SETUP = '{"scripts":[],"channel":false,"windows":false}';
  const GRID = 5;
  const INSET = 2;
  const FRAME = ".omfp-floating-widget, .omfp-floating-file";
  const EDGE = ".omfp-splitter";

  function placeholder(id) {
    for (const el of document.querySelectorAll(SELECTOR)) {
      if (el.dataset.omfpWebView === id) return el;
    }
    return null;
  }

  let recorded = 0;
  function record(id, kind, detail) {
    const el = placeholder(id);
    if (el === null) return undefined;
    recorded += 1;
    const seq = recorded;
    let events;
    try { events = JSON.parse(el.dataset.omfpWebViewEvents ?? "[]"); }
    catch { events = []; }
    events.push({ seq, kind, detail });
    el.dataset.omfpWebViewEvents = JSON.stringify(events.slice(-omfp.recorded));
    return seq;
  }

  const dispatch = (id, type, detail) =>
    placeholder(id)?.dispatchEvent(new CustomEvent(type, { detail, bubbles: type === "omfp-web-view-menu" }));

  let nextKey = 0;
  const pending = new Map();
  const ask = (id, request) => {
    nextKey += 1;
    const key = nextKey;
    return new Promise((resolve) => {
      pending.set(key, { id, resolve });
      send({ ...request, id, key });
    });
  };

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

  const reports = {
    navigated(id, url, canGoBack, canGoForward) {
      const detail = { url, canGoBack, canGoForward };
      dispatch(id, "omfp-web-view-navigate", { ...detail, seq: record(id, "navigate", detail) });
    },
    loaded(id) {
      dispatch(id, "omfp-web-view-load", { seq: record(id, "load", null) });
    },
    message(id, json) {
      let data;
      try { data = JSON.parse(json); } catch { return; }
      dispatch(id, "omfp-web-view-message", { data });
    },
    opened(id, url, userGesture, popup) {
      dispatch(
        id,
        "omfp-web-view-open",
        typeof popup === "string" ? { url, userGesture, popup } : { url, userGesture }
      );
    },
    closed(id) {
      for (const [key, entry] of [...pending]) {
        if (entry.id === id) {
          pending.delete(key);
          entry.resolve(null);
        }
      }
      const el = placeholder(id);
      if (el !== null) el.dataset.omfpWebViewClosed = "";
      dispatch(id, "omfp-web-view-close");
    },
    focused(id, focused) {
      dispatch(id, "omfp-web-view-focus", { focused: focused === true });
    },
    shortcut(id, shortcutId) {
      dispatch(id, "omfp-web-view-shortcut", shortcutId);
    },
    answered(id, key, value) {
      const entry = pending.get(key);
      if (!entry || entry.id !== id) return;
      pending.delete(key);
      entry.resolve(value);
    },
    freeze(id, dataUrl) {
      const el = placeholder(id);
      if (el === null || typeof dataUrl !== "string") return;
      const box = el.getBoundingClientRect();
      const rect = shown(el);
      let img = el.querySelector(":scope > img[data-omfp-web-view-capture]");
      if (img === null) {
        img = document.createElement("img");
        img.dataset.omfpWebViewCapture = "";
        img.alt = "";
        el.append(img);
      }
      img.style.cssText =
        "position:absolute;pointer-events:none;object-fit:cover;object-position:left top;" +
        `left:${rect.left - box.left}px;top:${rect.top - box.top}px;width:${rect.width}px;height:${rect.height}px`;
      img.src = dataUrl;
    },
    thaw(id) {
      placeholder(id)?.querySelector(":scope > img[data-omfp-web-view-capture]")?.remove();
    }
  };

  function isVisible(element, rect) {
    if (rect.width <= 2 * INSET || rect.height <= 2 * INSET) return false;
    if (typeof element.checkVisibility === "function") {
      return element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0;
  }

  function covered(element, rect) {
    const floating = element.closest(FRAME);
    const rows = Math.min(16, Math.max(GRID, Math.ceil(rect.height / 50) + 1));
    const cols = Math.min(16, Math.max(GRID, Math.ceil(rect.width / 50) + 1));
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const x = rect.left + INSET + ((rect.width - 2 * INSET) * c) / (cols - 1);
        const y = rect.top + INSET + ((rect.height - 2 * INSET) * r) / (rows - 1);
        const top = document.elementFromPoint(x, y);
        if (top === null || element.contains(top) || top.closest(EDGE) !== null) continue;
        if (floating !== null && top.closest(".omfp-floating-file__resize")?.closest(FRAME) === floating) continue;
        return true;
      }
    }
    return false;
  }

  let lastSnapshot = "";
  function publish() {
    const slots = [];
    const present = new Set();
    for (const el of document.querySelectorAll(SELECTOR)) {
      const id = el.dataset.omfpWebView;
      if (!id) continue;
      present.add(id);
      const rect = shown(el);
      const visible = isVisible(el, rect);
      const isCovered = visible && covered(el, rect);
      slots.push({
        id,
        url: el.dataset.url ?? "about:blank",
        setup: el.dataset.setup ?? NO_SETUP,
        popup: el.dataset.popup ?? null,
        instanceKey: el.dataset.instanceKey ?? null,
        shortcuts: el.dataset.shortcuts ?? null,
        x: Math.round(rect.left * 10) / 10,
        y: Math.round(rect.top * 10) / 10,
        w: Math.round(rect.width * 10) / 10,
        h: Math.round(rect.height * 10) / 10,
        visible,
        covered: isCovered
      });
    }
    for (const [key, entry] of [...pending]) {
      if (!present.has(entry.id)) {
        pending.delete(key);
        entry.resolve(null);
      }
    }
    const json = JSON.stringify({ action: "sync", slots });
    if (json !== lastSnapshot) {
      lastSnapshot = json;
      postNative(json);
    }
  }

  const start = () => {
    new MutationObserver(publish).observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-url", "data-setup", "data-popup", "data-instance-key", "data-shortcuts", "data-omfp-web-view"]
    });
    publish();
  };
  if (document.documentElement) start();
  else document.addEventListener("readystatechange", start, { once: true });

  const tick = () => {
    publish();
    paint();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  window.__omfpWebViews = {
    ...reports,
    command(id, name) {
      send({ action: "command", id, name });
    },
    post(id, json) {
      if (typeof json !== "string" || json.length > omfp.maxMessage) return;
      send({ action: "post", id, json });
    },
    edit(id, name) {
      if (!["cut", "copy", "paste", "selectAll"].includes(name)) return;
      send({ action: "edit", id, name });
    },
    find(id, text, options) {
      if (typeof text !== "string" || text === "") return Promise.resolve(null);
      return ask(id, {
        action: "find",
        text,
        forward: options?.forward !== false,
        matchCase: options?.matchCase === true,
        next: options?.next === true
      });
    },
    stopFind(id) {
      send({ action: "stopFind", id });
    },
    insertCSS(id, css) {
      if (typeof css !== "string") return Promise.resolve();
      return ask(id, { action: "insertCSS", css }).then(() => {});
    },
    close(id) {
      send({ action: "close", id });
    }
  };
})(__OMFP__);
