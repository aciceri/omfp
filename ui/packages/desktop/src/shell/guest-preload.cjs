// The preload of every page a widget's `WebView` shows (a `<webview>` guest, or a popup's native view), in its top
// frame only (no `nodeIntegrationInSubFrames`: frames of other sites never get the widget's scripts or its channel),
// sandboxed and context-isolated. At each document start it asks the main process for its view's setup (UI-687):
//
// - `scripts` run in the page's own world before the page's scripts, through `webFrame.executeJavaScript` (the page's
//   CSP does not apply to them);
// - with `channel`, `window.omfp.post(data)` hands `data` as JSON to the widget's `onMessage` (`sendToHost` straight to
//   the window's page for a `<webview>`, through the main process for a popup's view) and `window.omfp.listen(listener)`
//   gets the widget's `post`s. The page's own code cannot pass itself off as the widget: messages come over IPC into
//   this isolated world, which the page never reaches.
const { contextBridge, ipcRenderer, webFrame } = require("electron");

const MAX_MESSAGE = 1 << 20;
const setup = ipcRenderer.sendSync("omfp:guest-setup");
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
