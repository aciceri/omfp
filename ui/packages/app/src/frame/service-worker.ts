/**
 * The page's side of the service worker (`src/sw.ts`): a browser's window registers `/sw.js` with scope `/`, the
 * desktop app's window never (it draws web pages itself, `__omfpWebViews`, and has no Web Push) (UI-1013). Through
 * the registration the window shows its system notifications where `new Notification` throws (Chrome on Android,
 * UI-1014) and subscribes to the daemon's pushes (`push.ts`, UI-1015); the worker reports presses of the app's
 * notifications as `message` events.
 */

import { isNotificationClick, type NotificationClick } from "../sw.ts";

/** The service worker as the window uses it. */
export interface WorkerNotifications {
  /** Shows a system notification through the active worker's registration. */
  show(title: string, options: NotificationOptions): Promise<void>;
  /** Calls `listener` on each press of one of the app's notifications the worker reports here; returns its removal. */
  onClick(listener: (click: NotificationClick) => void): () => void;
  /** The push manager of the active worker's registration; `undefined` where the browser has none. */
  pushManager(): Promise<PushManager | undefined>;
}

/** Where the window registers the worker, and what tells the desktop app's window. */
export interface WorkerPage {
  readonly serviceWorker: ServiceWorkerContainer | undefined;
  /** The desktop app's window (`hasNativeWebViews`). */
  readonly desktop: boolean;
}

/** Registers `/sw.js` in a browser; `undefined` in the desktop window and where there are no service workers. */
export function registerServiceWorker(page: WorkerPage): WorkerNotifications | undefined {
  const container = page.serviceWorker;
  if (page.desktop || container === undefined) {
    return undefined;
  }
  // A failed registration (an insecure origin) fails what needs the worker, each use reporting it in its own way; no
  // use, no unhandled rejection.
  const ready = container.register("/sw.js", { scope: "/" }).then(() => container.ready);
  ready.catch(() => undefined);
  return {
    show: async (title, options) => {
      const registration = await ready;
      await registration.showNotification(title, options);
    },
    onClick: (listener) => {
      const receive = (event: MessageEvent) => {
        if (isNotificationClick(event.data)) {
          listener(event.data);
        }
      };
      container.addEventListener("message", receive);
      return () => container.removeEventListener("message", receive);
    },
    pushManager: async () => {
      const registration = await ready;
      return "pushManager" in registration ? registration.pushManager : undefined;
    },
  };
}
