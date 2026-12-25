/**
 * The app on a touch screen (UI-205). A phone's on-screen keyboard comes in two kinds: Android's makes the page shorter
 * (UI-424), iOS's lies over a page that keeps its height, and iOS then pans the page to show the focused field. So the
 * app takes the visual viewport's height, the page is put back at its top (UI-1863), and a drag that no scroll area
 * takes does not pan it (UI-1864).
 */

/** Zoomed in further than this, the user pans the page on purpose. */
const ZOOMED = 1.01;
/** A drag on a text field that begins this long (ms) after the press moves the caret. */
const LONG_PRESS = 350;

/** Whether a scroll area between `target` and the page can still move for a finger that moved by `dy`. */
export function scrollsFor(target: Element, dy: number): boolean {
  for (let element: Element | null = target; element !== null; element = element.parentElement) {
    const room = element.scrollHeight - element.clientHeight;
    if (room > 0 && /auto|scroll/.test(getComputedStyle(element).overflowY)) {
      // Down moves towards the start; a pixel of rounding is no room.
      if (dy > 0 ? element.scrollTop > 0 : element.scrollTop < room - 1) {
        return true;
      }
    }
  }
  return false;
}

const isField = (element: Element | null) =>
  element?.matches("input, textarea, select, iframe, [contenteditable]:not([contenteditable=false])") === true;

/** Keeps a drag that nothing scrolls from panning or bouncing the page (UI-1864). */
function holdPage(zoomed: () => boolean, signal: AbortSignal): void {
  let start: { x: number; y: number; at: number } | undefined;
  let held = false;
  document.addEventListener(
    "touchstart",
    (event) => {
      const [touch] = event.touches;
      start =
        touch !== undefined && event.touches.length === 1
          ? { x: touch.clientX, y: touch.clientY, at: event.timeStamp }
          : undefined;
      held = false;
    },
    { passive: true, signal },
  );
  document.addEventListener(
    "touchmove",
    (event) => {
      const [touch] = event.touches;
      if (start !== undefined && touch !== undefined && event.target instanceof Element) {
        // The browser takes a drag for good at its first move: so is this decided there.
        const dx = touch.clientX - start.x;
        const dy = touch.clientY - start.y;
        const caret = isField(event.target) && event.timeStamp - start.at > LONG_PRESS;
        held =
          Math.abs(dy) > Math.abs(dx) &&
          !zoomed() &&
          !caret &&
          !event.target.matches("input[type=range]") &&
          document.getSelection()?.isCollapsed !== false &&
          !scrollsFor(event.target, dy);
        start = undefined;
      }
      if (held && event.cancelable) {
        event.preventDefault();
      }
    },
    { passive: false, signal },
  );
}

/** Keeps the app in the visual viewport until the returned function is called. */
export function followVisualViewport(viewport: VisualViewport): () => void {
  const root = document.documentElement;
  const done = new AbortController();
  const { signal } = done;
  const zoomed = () => viewport.scale > ZOOMED;
  const update = () => {
    root.style.setProperty("--vvh", `${Math.round(viewport.height * (viewport.scale || 1))}px`);
    settle();
  };
  /** The app is no taller than what is seen: whatever iOS panned to show the field hides a part of it. */
  const settle = () => {
    if (!zoomed() && (window.scrollY !== 0 || viewport.offsetTop > 0)) {
      window.scrollTo(0, 0);
    }
  };
  update();
  viewport.addEventListener("resize", update, { signal });
  viewport.addEventListener("scroll", settle, { signal });
  window.addEventListener("scroll", settle, { signal });
  holdPage(zoomed, signal);
  return () => {
    done.abort();
    root.style.removeProperty("--vvh");
  };
}
