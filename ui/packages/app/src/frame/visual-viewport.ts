/**
 * The app on a touch screen (UI-205). A phone's on-screen keyboard comes in two kinds: Android's makes the page shorter
 * (UI-424), iOS's lies over a page that keeps its height, and iOS then pans the page to show the focused field. So the
 * app takes the visual viewport's height, the page is put back at its top (UI-1863), and a drag that no scroll area
 * takes does not pan it (UI-1864). What the keyboard leaves room for is said on `<html>` as `data-keyboard`, for the
 * styles (UI-1867, UI-1868).
 *
 * In WebKit, a page that prevents a finger's move takes the whole touch from the browser: the tap, the selection of a
 * word and the menu with Copy and Paste with it. So the styles keep the page still (`data-still`), moves are prevented
 * only where those cannot, and nobody hears of the drift of a finger at rest (UI-2197).
 */

/** An on-screen keyboard is at least this tall (px): browser bars and a hardware keyboard's shortcut bar are not. */
const KEYBOARD_MIN = 150;
/** Under this height (px) the app has room for the composer, but not for the bars around the conversation. */
const TIGHT_BELOW = 200;
/** Zoomed in further than this, the user pans the page on purpose. */
const ZOOMED = 1.01;
/**
 * iOS draws its bar of field arrows over the bottom of the page in some browsers, which leave it out of the visual
 * viewport, and nothing tells the page. Over the status bar and the keyboard that bar makes for more than this many
 * px of the screen, held upright and sideways; less means that the bar is not counted.
 */
const COUNTED_OVER = { portrait: 408, landscape: 230 } as const;
/** A screen whose shorter side is at least this long (px) is an iPad's; the longest of an iPhone's is 440. */
const IPAD_FROM = 700;
/** iOS closes the keyboard this long (ms) after the field lost the focus, at the latest. */
const KEYBOARD_CLOSES = 500;
/** A drag on a text field that begins this long (ms) after the press moves the caret. */
const LONG_PRESS = 350;
/** A finger this close (px) to where it went down is at rest. iOS itself lets one drift by 10 px before it drags. */
const DRIFT = 6;

export interface ViewportReading {
  /** The height the user sees (px), as if the page was not zoomed. */
  readonly height: number;
  /** The tallest that height is known to get at this width (px). */
  readonly full: number;
  /** Whether a field of the app has the focus. */
  readonly editing: boolean;
  /** An iPhone's screen, see {@link iphoneScreen}. */
  readonly ios: IphoneScreen | undefined;
}

/** The screen's height as an iPhone is held (px), and how it is held. */
export interface IphoneScreen {
  readonly screen: number;
  readonly held: keyof typeof COUNTED_OVER;
}

/**
 * The iPhone's screen, from the size iOS gives as if held upright. `undefined` for an iPad (UI-2113): the bar of field
 * arrows is part of its keyboard, and its windows need not fill the screen.
 */
export function iphoneScreen(upright: Pick<Screen, "width" | "height">, portrait: boolean): IphoneScreen | undefined {
  if (Math.min(upright.width, upright.height) >= IPAD_FROM) {
    return undefined;
  }
  return portrait ? { screen: upright.height, held: "portrait" } : { screen: upright.width, held: "landscape" };
}

/**
 * What the styles need to know of the keyboard (`data-keyboard`), empty without one: `open`; `tight` when only the
 * composer fits above it; `covered` when iOS's bar of field arrows hides the bottom of the app.
 */
export function keyboardState({ height, full, editing, ios }: ViewportReading): readonly string[] {
  if (!editing || full - height < KEYBOARD_MIN) {
    return [];
  }
  return [
    "open",
    ...(height < TIGHT_BELOW ? ["tight"] : []),
    ...(ios !== undefined && ios.screen - height < COUNTED_OVER[ios.held] ? ["covered"] : []),
  ];
}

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

/** Whether words are selected on the page or in the field `target`: a drag may be one of their handles. */
const selects = (target: Element) =>
  document.getSelection()?.isCollapsed === false ||
  ((target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) &&
    target.selectionStart !== target.selectionEnd);

/**
 * Keeps the moves of a finger at rest from the page (UI-2197). Chrome does so by itself; WebKit sends each one, and a
 * single one prevented, here or by React Aria behind a dialog, ends the tap or the long press. What holds a finger from
 * its first move on, such as a dragged thread, listens on `window`, capturing.
 */
function ignoreDrift(signal: AbortSignal): void {
  let rest: { readonly x: number; readonly y: number } | undefined;
  const options = { capture: true, passive: true, signal };
  window.addEventListener(
    "touchstart",
    ({ touches: [touch, second] }) => {
      rest = touch !== undefined && second === undefined ? { x: touch.clientX, y: touch.clientY } : undefined;
    },
    options,
  );
  window.addEventListener(
    "touchmove",
    (event) => {
      const [touch] = event.touches;
      if (touch && rest && Math.hypot(touch.clientX - rest.x, touch.clientY - rest.y) < DRIFT) {
        event.stopPropagation();
      } else {
        rest = undefined;
      }
    },
    options,
  );
}

/** Keeps a drag that nothing scrolls from panning the page (UI-1864) while it `pans`, which no style prevents. */
function holdPage(pans: () => boolean, signal: AbortSignal): void {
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
        // The browser takes a drag for good at its first moves: so is this decided at the first one heard of.
        const dx = touch.clientX - start.x;
        const dy = touch.clientY - start.y;
        const caret = isField(event.target) && event.timeStamp - start.at > LONG_PRESS;
        held =
          Math.abs(dy) > Math.abs(dx) &&
          pans() &&
          !caret &&
          !event.target.matches("input[type=range]") &&
          !selects(event.target) &&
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
  const tallest = new Map<number, number>();
  const zoomed = () => viewport.scale > ZOOMED;
  /** Whether a keyboard hides the lower part of the page: iOS then lets a finger pan to it, whatever the styles say. */
  let hidden = false;
  const ios = CSS.supports("-webkit-touch-callout", "none");
  const update = () => {
    const height = Math.round(viewport.height * (viewport.scale || 1));
    const full = Math.max(height, root.clientHeight, tallest.get(root.clientWidth) ?? 0);
    tallest.set(root.clientWidth, full);
    hidden = full - height >= KEYBOARD_MIN;
    root.toggleAttribute("data-still", !zoomed());
    const keyboard = keyboardState({
      height,
      full,
      editing: isField(document.activeElement) && document.activeElement?.closest(".omfp-app") !== null,
      ios: ios ? iphoneScreen(screen, matchMedia("(orientation: portrait)").matches) : undefined,
    });
    root.style.setProperty("--vvh", `${height}px`);
    if (keyboard.length > 0) {
      root.setAttribute("data-keyboard", keyboard.join(" "));
    } else {
      root.removeAttribute("data-keyboard");
    }
    settle();
  };
  /** The app is no taller than what is seen: whatever iOS panned to show the field hides a part of it. */
  const settle = () => {
    if (!zoomed() && (window.scrollY !== 0 || viewport.offsetTop > 0)) {
      window.scrollTo(0, 0);
    }
  };
  let closing: ReturnType<typeof setTimeout> | undefined;
  update();
  viewport.addEventListener("resize", update, { signal });
  viewport.addEventListener("scroll", settle, { signal });
  window.addEventListener("scroll", settle, { signal });
  document.addEventListener(
    "focusin",
    (event) => event.target instanceof Element && isField(event.target) && update(),
    {
      signal,
    },
  );
  // The app keeps its shape until the keyboard is gone; an app whose window was made shorter hears of no resize.
  document.addEventListener(
    "focusout",
    () => {
      clearTimeout(closing);
      closing = setTimeout(update, KEYBOARD_CLOSES);
    },
    { signal },
  );
  ignoreDrift(signal);
  holdPage(() => hidden && !zoomed(), signal);
  return () => {
    done.abort();
    clearTimeout(closing);
    root.removeAttribute("data-keyboard");
    root.removeAttribute("data-still");
    root.style.removeProperty("--vvh");
  };
}
