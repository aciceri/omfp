/**
 * What the phone apps and the page they show tell each other (UI-2110, UI-2111, UI-2112, UI-2118). The app defines
 * `window.omfpIos` on every page it opens and fires {@link IOS_CHANGED} after changing it. The page posts its
 * {@link Place} to the message handler `omfpPlace`, so each window of an iPad comes back to its own chat. Neither side
 * needs the other's newest version: a field the app does not send counts as absent, and without the app nothing is told.
 */

import type { ConnectionStatus } from "@omfp/client";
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

/** UI-2119. A page may ask for the picker. Only a native button can select, add or remove a server. */
export function serverPicker(page: object): (() => void) | undefined {
  const { webkit } = page as {
    webkit?: { messageHandlers?: { omfpServers?: { postMessage(request: "show"): void } } };
  };
  const handler = webkit?.messageHandlers?.omfpServers;
  return typeof handler?.postMessage === "function" ? () => handler.postMessage("show") : undefined;
}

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

/** Only this tab's connection kind crosses the bridge. The hello, errors and sign-in stay in the page. */
export function tellConnection(page: object, kind: ConnectionStatus["kind"]): void {
  const { webkit } = page as {
    webkit?: { messageHandlers?: { omfpConnection?: { postMessage(kind: ConnectionStatus["kind"]): void } } };
  };
  webkit?.messageHandlers?.omfpConnection?.postMessage(kind);
}
