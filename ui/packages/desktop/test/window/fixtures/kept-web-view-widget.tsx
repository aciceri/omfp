// A widget showing a page kept under one `instanceKey` (UI-1720) for every window, each callback written to its log
// (one JSON line each) for the window tests to read, with buttons: `post` and `close` act on the page through the
// handle, `cover` lays omfp's UI over the view, `mount` takes the `WebView` away and gives it back. Props: `url`,
// `scripts`, `instanceKey`. `focus` hands the page the keys, `hide` hides the `WebView` without unmounting it; Ctrl+L in
// the page is a shortcut (UI-1611). A page's popup (UI-698) is stored for every window (`useStored`) and shown under a key of its
// own in a second `WebView`, as a browser's tab would be.
import { WebView, type WebViewHandle, type WebViewWindowRequest } from "omfp/kit";
import { useStored } from "omfp/sdk";
import { useRef, useState } from "react";

export default function KeptWebViewTest({
  url,
  scripts = [],
  instanceKey = "kept",
}: {
  url: string;
  scripts?: string[];
  instanceKey?: string;
}) {
  const view = useRef<WebViewHandle>(null);
  const [log, setLog] = useState<string[]>([]);
  const [cover, setCover] = useState(false);
  // A small dialog in a corner of the widget, outside the WebView's slot.
  const [dialog, setDialog] = useState(false);
  const [mounted, setMounted] = useState(true);
  const [hidden, setHidden] = useState(false);
  // A second WebView of the key that closes the page from its ref callback, as soon as it has a handle.
  const [closer, setCloser] = useState(false);
  // `reset` puts the widget back as it started, its WebView mounted anew (a new placeholder for the key).
  const [generation, setGeneration] = useState(0);
  const [popup, setPopup] = useStored<WebViewWindowRequest | null>("popup", null);
  const add = (kind: string, value?: unknown) => setLog((lines) => [...lines, JSON.stringify({ kind, value })]);
  const button = (name: string, act: () => void) => (
    <button type="button" data-test={name} onClick={act}>
      {name}
    </button>
  );
  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
      <div>
        {button("post", () => view.current?.post({ type: "ping" }))}
        {button("close", () => view.current?.close())}
        {button("cover", () => setCover((covered) => !covered))}
        {button("dialog", () => setDialog((open) => !open))}
        {button("mount", () => setMounted((shown) => !shown))}
        {button("hide", () => setHidden((hide) => !hide))}
        {button("focus", () => view.current?.focus())}
        {button("close-at-once", () => setCloser(true))}
        {button("reset", () => {
          setCover(false);
          setDialog(false);
          setHidden(false);
          setCloser(false);
          setMounted(true);
          setGeneration((count) => count + 1);
        })}
      </div>
      <div style={{ position: "relative", flex: "1 1 auto", minHeight: 0 }}>
        {mounted ? (
          <WebView
            key={generation}
            ref={view}
            instanceKey={instanceKey}
            url={url}
            scripts={scripts}
            style={{ position: "absolute", inset: 0, display: hidden ? "none" : undefined }}
            shortcuts={[{ id: "address", key: "l", ctrl: true }]}
            onShortcut={(id) => add("shortcut", id)}
            onNavigate={(location) => add("navigate", location)}
            onLoad={() => add("load")}
            onMessage={(data) => add("message", data)}
            onClose={() => add("close")}
            onFocusChange={(focused) => add("focus", focused)}
            onOpenWindow={(request) => {
              add("open", request);
              if (request.popup !== undefined) setPopup(request);
            }}
          />
        ) : null}
        {closer ? (
          <WebView
            ref={(handle) => {
              // Closed at once, and gone at once: the page still goes for every window.
              if (handle === null) return;
              handle.close();
              setCloser(false);
            }}
            instanceKey={instanceKey}
            url={url}
            style={{ position: "absolute", inset: 0, opacity: 0 }}
          />
        ) : null}
        {cover ? (
          <div data-test-cover style={{ position: "absolute", inset: 0, background: "rgba(0, 0, 0, 0.5)" }} />
        ) : null}
      </div>
      {popup === null ? null : (
        <div style={{ position: "relative", flex: "0 0 30%" }}>
          <WebView
            instanceKey={`popup:${popup.popup}`}
            url={popup.url}
            popup={popup.popup}
            scripts={scripts}
            style={{ position: "absolute", inset: 0 }}
            onLoad={() => add("popup-load")}
            onClose={() => {
              add("popup-close");
              setPopup(null);
            }}
          />
        </div>
      )}
      {dialog ? (
        <div role="dialog" aria-label="Test dialog" style={{ width: 40, height: 20 }}>
          dialog
        </div>
      ) : null}
      <pre data-test-log style={{ display: "none" }}>
        {log.join("\n")}
      </pre>
    </div>
  );
}
