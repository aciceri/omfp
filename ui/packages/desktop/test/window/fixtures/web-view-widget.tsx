// A widget showing a page through the kit's `WebView`, every callback written to its log (one JSON line each) for the
// window tests to read, with buttons for the handle; a page's new window with a popup token is shown in a second
// `WebView` adopting it (UI-698), which `drop-popup` takes away, `hold`/`adopt` delay and `popup-mute` gives a new
// setup; `tick` adds an element, a change of the window's page unrelated to the views. Props: `url`, `scripts`, `windows` (handle new windows).
import { WEB_VIEW_MENU_EVENT, WebView, type WebViewHandle, type WebViewWindowRequest } from "omfp/kit";
import { useRef, useState } from "react";

export default function WebViewTest({
  url,
  scripts = [],
  windows = false,
}: {
  url: string;
  scripts?: string[];
  windows?: boolean;
}) {
  const view = useRef<WebViewHandle>(null);
  const popupView = useRef<WebViewHandle>(null);
  const [log, setLog] = useState<string[]>([]);
  const [popup, setPopup] = useState<WebViewWindowRequest | undefined>(undefined);
  // With `hold`, a page's popup waits until `adopt` shows it.
  const [hold, setHold] = useState(false);
  const [held, setHeld] = useState<WebViewWindowRequest | undefined>(undefined);
  // With `muted`, the popup's `WebView` takes no messages: a new setup.
  const [muted, setMuted] = useState(false);
  const [ticks, setTicks] = useState(0);
  const [shortcuts, setShortcuts] = useState(true);
  const [addressId, setAddressId] = useState("address");
  const add = (kind: string, value?: unknown) => setLog((lines) => [...lines, JSON.stringify({ kind, value })]);
  const button = (name: string, act: () => void) => (
    <button type="button" data-test={name} onClick={act}>
      {name}
    </button>
  );
  return (
    <div
      style={{ height: "100%", display: "flex", flexDirection: "column" }}
      ref={(element) => {
        if (element === null) return;
        const menu = (event: Event) => add("menu", (event as CustomEvent).detail);
        element.addEventListener(WEB_VIEW_MENU_EVENT, menu);
        return () => element.removeEventListener(WEB_VIEW_MENU_EVENT, menu);
      }}
    >
      <div>
        {button("back", () => view.current?.back())}
        {button("forward", () => view.current?.forward())}
        {button("reload", () => view.current?.reload())}
        {button("focus", () => view.current?.focus())}
        {button("blur", () => view.current?.blur())}
        {button("post", () => view.current?.post({ type: "ping" }))}
        {button("find", () => {
          void view.current?.find("Click").then((found) => add("found", found));
        })}
        {button("css", () => {
          void view.current?.insertCSS("body { border-top: 7px solid rgb(1, 2, 3) }").then(() => add("css"));
        })}
        {button("drop-popup", () => setPopup(undefined))}
        {button("hold", () => setHold((holding) => !holding))}
        {button("adopt", () => setPopup(held))}
        {button("popup-mute", () => setMuted((mute) => !mute))}
        {button("shortcuts", () => setShortcuts((enabled) => !enabled))}
        {button("change-shortcut", () => setAddressId((id) => (id === "address" ? "changed" : "address")))}
        {button("popup-focus", () => popupView.current?.focus())}
        {button("popup-find", () => {
          void popupView.current?.find("Click").then((found) => add("popup-found", found));
        })}
        {button("popup-css", () => {
          void popupView.current?.insertCSS("body { border-top: 7px solid rgb(4, 5, 6) }").then(() => add("popup-css"));
        })}
        {button("tick", () => setTicks((count) => count + 1))}
        {Array.from({ length: ticks }, (_, at) => (
          <i key={at} data-test-tick={at + 1} />
        ))}
      </div>
      <WebView
        ref={view}
        shortcuts={[{ id: addressId, key: "l", ctrl: true }]}
        onShortcut={shortcuts ? (id) => add("shortcut", id) : undefined}
        url={url}
        scripts={scripts}
        style={{ flex: "1 1 60%", minHeight: 0 }}
        onNavigate={(location) => add("navigate", location)}
        onLoad={() => add("load")}
        onMessage={(data) => add("message", data)}
        onOpenWindow={
          windows
            ? (request) => {
                add("open", request);
                if (request.popup !== undefined) (hold ? setHeld : setPopup)(request);
              }
            : undefined
        }
        onClose={() => add("close")}
        onFocusChange={(focused) => add("focus", focused)}
      />
      {popup === undefined ? null : (
        <WebView
          ref={popupView}
          url={popup.url}
          popup={popup.popup}
          scripts={scripts}
          style={{ flex: "1 1 40%", minHeight: 0 }}
          shortcuts={[{ id: "popup-address", key: "l", ctrl: true }]}
          onShortcut={(id) => add("popup-shortcut", id)}
          onNavigate={(location) => add("popup-navigate", location)}
          onMessage={muted ? undefined : (data) => add("popup-message", data)}
          onLoad={() => add("popup-load")}
          onClose={() => add("popup-close")}
        />
      )}
      <pre data-test-log style={{ display: "none" }}>
        {log.join("\n")}
      </pre>
    </div>
  );
}
