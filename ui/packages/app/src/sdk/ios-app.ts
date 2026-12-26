/**
 * What the iOS app (`ios/`) and the page it shows tell each other (UI-2110, UI-2111, UI-2112). The app defines
 * `window.omfpIos` on every page it opens and fires {@link IOS_CHANGED} after changing it. The page posts its
 * {@link Place} to the message handler `omfpPlace`, so each window of an iPad comes back to its own chat. Neither side
 * needs the other's newest version: a field the app does not send counts as absent, and without the app nothing is told.
 */

import type { Place } from "./place.ts";

/** What the app says about the window the page is in. */
export interface IosApp {
  /** A hardware keyboard is in use: attached, and no on-screen keyboard is up. Enter need not be a line break. */
  readonly keyboard: boolean;
  /** The app opens further windows: an iPad does, an iPhone has one. */
  readonly windows: boolean;
}

/** The event the app fires on the page once it changed `window.omfpIos`. */
export const IOS_CHANGED = "omfp-ios-changed";

/** What the iOS app says about `page`'s window; `undefined` in a browser or the desktop app. */
export function iosApp(page: object): IosApp | undefined {
  const { omfpIos } = page as { omfpIos?: unknown };
  if (typeof omfpIos !== "object" || omfpIos === null) {
    return undefined;
  }
  const { keyboard, windows } = omfpIos as Record<string, unknown>;
  return { keyboard: keyboard === true, windows: windows === true };
}

/** Tells the iOS app where `page`'s window is now; does nothing without the app. */
export function tellPlace(page: object, place: Place): void {
  const { webkit } = page as {
    webkit?: { messageHandlers?: { omfpPlace?: { postMessage(place: Place): void } } };
  };
  webkit?.messageHandlers?.omfpPlace?.postMessage(place);
}
