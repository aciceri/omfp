// The preload of every page a widget's `WebView` shows (a `<webview>` guest, or a popup's native view), in its top
// frame only (no `nodeIntegrationInSubFrames`: frames of other sites never get the widget's scripts or its channel),
// sandboxed and context-isolated. At each document start it asks the main process for its view's setup (UI-687):
//
// - touchpad pinch zooms the guest, not the desktop (UI-1610);
// - `scripts` run in the page's own world before the page's scripts, through `webFrame.executeJavaScript` (the page's
//   CSP does not apply to them);
// - with `channel`, `window.omfp.post(data)` hands `data` as JSON to the widget's `onMessage` (`sendToHost` straight to
//   the window's page for a `<webview>`, through the main process for a popup's view) and `window.omfp.listen(listener)`
//   gets the widget's `post`s. The page's own code cannot pass itself off as the widget: messages come over IPC into
//   this isolated world, which the page never reaches.
const { contextBridge, ipcRenderer, webFrame } = require("electron");

const MAX_MESSAGE = 1 << 20;
const setup = ipcRenderer.sendSync("omfp:guest-setup");

// Chromium sends the visual pinch of an embedded guest to the outer viewport, but sends its Ctrl+wheel events
// to the guest. The embedder magnifies the guest's surface so the page does not reflow. Native popups have
// their own root viewport, so they can use Electron's visual zoom directly.
if (setup?.transport === "host") {
  let pan;
  ipcRenderer.on("omfp:zoom-pan", (_event, bounds) => {
    pan = bounds;
  });
  const canPan = (delta, before, after) => (delta < 0 && before > 0) || (delta > 0 && after > 0);
  window.addEventListener(
    "wheel",
    (event) => {
      // Chromium presents a fullscreen guest outside the clipped surface; its input belongs to the page.
      if (document.fullscreenElement || !event.isTrusted || !event.cancelable || event.defaultPrevented) return;
      if (event.ctrlKey && event.deltaY) {
        event.preventDefault();
        ipcRenderer.sendToHost("omfp:zoom-input", "pinch", event.deltaY, event.clientX, event.clientY);
      } else if (pan && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? innerHeight : 1;
        if (!canPan(event.deltaX, pan.left, pan.right) && !canPan(event.deltaY, pan.top, pan.bottom)) return;
        event.preventDefault();
        ipcRenderer.sendToHost("omfp:zoom-input", "pan", event.deltaX * unit, event.deltaY * unit);
      }
    },
    { passive: false },
  );
} else if (setup?.transport === "main") {
  webFrame.setVisualZoomLevelLimits(1, 3);
  // Electron can ask a covered page to leave fullscreen before Chromium publishes its element (UI-1725).
  // Keep the request until the matching leave, even when the element is not ready yet.
  /** @type {{ started: boolean } | undefined} */
  let pending;
  const exitIfReady = async () => {
    const request = pending;
    if (!request || request.started || !document.fullscreenElement) return;
    request.started = true;
    // Leave nested elements in this isolated world. A late completion cannot end the next session.
    for (let left = 0; pending === request && document.fullscreenElement && left < 16; left += 1) {
      try {
        await document.exitFullscreen();
      } catch {
        return;
      }
    }
  };
  ipcRenderer.on("omfp:exit-fullscreen", (_event, requested) => {
    pending = requested === true ? { started: false } : undefined;
    if (pending) void exitIfReady();
  });
  window.addEventListener(
    "fullscreenchange",
    (event) => {
      if (event.isTrusted && pending) void exitIfReady();
    },
    true,
  );
}

if (setup) {
  if (setup.channel) {
    const listeners = new Set();
    contextBridge.exposeInMainWorld("omfp", {
      post(data) {
        const json = JSON.stringify(data);
        if (json === undefined) throw new TypeError("omfp.post: the data has no JSON form");
        if (json.length > MAX_MESSAGE) return;
        if (setup.transport === "host") ipcRenderer.sendToHost("omfp:post", json);
        else ipcRenderer.send("omfp:post", json);
      },
      listen(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    ipcRenderer.on("omfp:deliver", (_event, json) => {
      const data = JSON.parse(json);
      for (const listener of listeners) {
        try {
          listener(data);
        } catch (error) {
          console.error(error);
        }
      }
    });
  }
  for (const script of setup.scripts) webFrame.executeJavaScript(script).catch((error) => console.error(error));
}
