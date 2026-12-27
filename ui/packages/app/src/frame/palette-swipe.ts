/** UI-1785. Observe a phone swipe without capturing a pointer or cancelling any browser gesture. */
import { type RefObject, useLayoutEffect } from "react";
import { SELECTED_THREAD, useHost } from "../sdk/index.ts";

type Start = Readonly<{
  id: number;
  x: number;
  y: number;
  at: number;
  target: Element;
  thread: string | undefined;
}>;

const busy = [
  "input",
  "select",
  "textarea",
  "button",
  "a",
  "pre",
  "table",
  "canvas",
  "video",
  "audio",
  "[contenteditable]",
  "[draggable=true]",
  "[role=slider]",
  "[role=button]",
  "[inert]",
  ".omfp-interactions",
  ".omfp-deck__card",
  ".omfp-tool-card",
  ".xterm",
].join(",");

function free(target: Element) {
  return (
    target.isConnected &&
    !target.closest(busy) &&
    document.getSelection()?.isCollapsed !== false &&
    (window.visualViewport?.scale ?? 1) <= 1.01 &&
    !document.querySelector("[aria-modal=true], dialog[open]")
  );
}

/** Do layout work only for a completed sideways gesture. */
function hasScroll(target: Element, root: Element) {
  for (let node: Element | null = target; node && node !== root; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (
      style.touchAction === "none" ||
      style.touchAction?.includes("pan-y") ||
      ((style.overflowX === "auto" || style.overflowX === "scroll") && node.scrollWidth > node.clientWidth + 1)
    )
      return true;
  }
  return false;
}

export function usePaletteSwipe(ref: RefObject<HTMLElement | null>, phone: boolean) {
  const host = useHost();
  useLayoutEffect(() => {
    const root = ref.current;
    if (!phone || !root) return;
    let start: Start | undefined;
    const cancel = () => {
      start = undefined;
    };
    const down = (event: TouchEvent) => {
      cancel();
      const { target, touches } = event;
      const point = touches[0];
      if (
        event.defaultPrevented ||
        touches.length !== 1 ||
        !point ||
        point.clientX < 36 ||
        point.clientX > innerWidth - 36 ||
        !(target instanceof Element) ||
        !target.closest(".omfp-frame__main, .omfp-transcript, .omfp-chat__empty") ||
        !free(target)
      )
        return;
      start = Object.freeze({
        id: point.identifier,
        x: point.clientX,
        y: point.clientY,
        at: event.timeStamp,
        target,
        thread: host.window.get(SELECTED_THREAD),
      });
    };
    const up = (event: TouchEvent) => {
      const from = start;
      cancel();
      const end = event.changedTouches[0];
      if (
        !from ||
        !end ||
        event.defaultPrevented ||
        event.touches.length ||
        event.changedTouches.length !== 1 ||
        end.identifier !== from.id ||
        event.timeStamp - from.at > 1000 ||
        from.thread !== host.window.get(SELECTED_THREAD)
      )
        return;
      const dx = Math.abs(end.clientX - from.x),
        dy = Math.abs(end.clientY - from.y);
      if (
        dx >= 60 &&
        dx >= dy * 2.5 &&
        free(from.target) &&
        root.contains(from.target) &&
        !hasScroll(from.target, root)
      )
        host.commands.run("palette.open", ["touch"]);
    };
    root.addEventListener("touchstart", down, { passive: true });
    root.addEventListener("touchcancel", cancel, { passive: true });
    root.addEventListener("touchend", up, { passive: true });
    return () => {
      root.removeEventListener("touchstart", down);
      root.removeEventListener("touchcancel", cancel);
      root.removeEventListener("touchend", up);
    };
  }, [ref, phone, host]);
}
