/**
 * When a window has reason to doubt its connection (UI-1850): it comes back to the front, is restored from the
 * browser's page cache, selected in the native server switcher (UI-2118), or online again. A phone can suspend a
 * window without closing its socket, so the window finds out by asking.
 */

/** Calls `wake` on each such moment until the returned function is called. */
export function onWake(page: { window: EventTarget; document: Document }, wake: () => void): () => void {
  const shown = () => {
    if (page.document.visibilityState === "visible") wake();
  };
  page.document.addEventListener("visibilitychange", shown);
  page.window.addEventListener("pageshow", wake);
  page.window.addEventListener("online", wake);
  page.window.addEventListener("omfp-shown", wake);
  return () => {
    page.document.removeEventListener("visibilitychange", shown);
    page.window.removeEventListener("pageshow", wake);
    page.window.removeEventListener("online", wake);
    page.window.removeEventListener("omfp-shown", wake);
  };
}
