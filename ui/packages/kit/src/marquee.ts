/**
 * A one-line title longer than its room scrolls to its end and back (the chat title, the mode line's thread title,
 * UI-1608): this hook measures; kit.css animates `[data-overflow]` once at motion `full`, then restores the ellipsis.
 */
import { type RefObject, useEffect, useRef } from "react";

/** Scroll speed of an overflowing title, the share of a pass it moves (it rests at each end), the shortest pass. */
const PX_PER_S = 30;
const MOVING_SHARE = 0.6;
const MIN_S = 4;

/**
 * Marks a one-line element whose text overflows it (`data-overflow`) and sets how far its text moves to show its end
 * (`--marquee-shift`) and how long one pass lasts (`--marquee-time`). Marks again after every render (the text
 * changed) and on every resize. A different title gets its own pass; resizing a title that still overflows
 * updates the distance but leaves the animation's timing alone.
 */
export function useMarquee(ref: RefObject<HTMLElement | null>): void {
  const lastText = useRef<string | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (element === null) {
      return undefined;
    }
    const mark = () => {
      const text = element.textContent;
      if (text !== lastText.current) {
        // The layout read below flushes the removal, so adding the mark back starts a new CSS animation.
        lastText.current = text;
        element.removeAttribute("data-overflow");
      }
      // A moving indent changes scrollWidth. Read the unshifted width even during the pass.
      element.style.setProperty("text-indent", "0", "important");
      const overflow = Math.round(element.scrollWidth - element.clientWidth);
      element.style.removeProperty("text-indent");
      if (overflow > 1) {
        element.style.setProperty("--marquee-shift", `${-overflow}px`);
        if (!element.hasAttribute("data-overflow")) {
          const seconds = Math.max(MIN_S, overflow / PX_PER_S / MOVING_SHARE);
          element.style.setProperty("--marquee-time", `${seconds.toFixed(1)}s`);
          element.setAttribute("data-overflow", "");
        }
      } else {
        element.removeAttribute("data-overflow");
      }
    };
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(mark);
    observer?.observe(element);
    mark();
    return () => observer?.disconnect();
  });
}
