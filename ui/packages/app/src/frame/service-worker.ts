/**
 * The page's side of the service worker (`src/sw.ts`): a browser's window registers `/sw.js` with scope `/`, the
 * desktop app's window never (it draws web pages itself, `__omfpWebViews`, and has no Web Push) (UI-1013). Through
 * the registration the window shows its system notifications where `new Notification` throws (Chrome on Android,
 * UI-1014) and subscribes to the daemon's pushes (`push.ts`, UI-1015); the worker reports presses of the app's
 * notifications as `message` events.
 */

import type { Importer } from "../sdk/modules.ts";
import { isNotificationClick, type NotificationClick, TAKE_OVER } from "../sw.ts";
import {
  CAPTURE_WIDGET_PATH_LIMIT,
  CAPTURE_WIDGET_PATHS,
  liveWidgetModulePath,
  timedWidgetPaths,
} from "../view/offline-widget.ts";

/** The service worker as the window uses it. */
export interface WorkerNotifications {
  /** Shows a system notification through the active worker's registration. */
  show(title: string, options: NotificationOptions): Promise<void>;
  /** Calls `listener` on each press of one of the app's notifications the worker reports here; returns its removal. */
  onClick(listener: (click: NotificationClick) => void): () => void;
  /** The push manager of the active worker's registration; `undefined` where the browser has none. */
  pushManager(): Promise<PushManager | undefined>;
  /** Puts the worker of the release the daemon serves now in charge, as far as it installs in a few seconds (UI-1871). */
  takeOver(): Promise<void>;
  /** Gives the first visit a short chance to capture the real widget import and its relative imports (UI-1601). */
  readonly importWidget?: Importer;
}

/** Where the window registers the worker, and what tells the desktop app's window. */
export interface WorkerPage {
  readonly serviceWorker: ServiceWorkerContainer | undefined;
  /** The desktop app's window (`hasNativeWebViews`). */
  readonly desktop: boolean;
}

// Only the first private widget import can wait. A failed or slow install never holds other UI or makes widgets fail.
const CONTROL_GRACE_MS = 750;

function controllerGate(container: ServiceWorkerContainer, ready: Promise<ServiceWorkerRegistration>): Promise<void> {
  if (container.controller) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      container.removeEventListener("controllerchange", changed);
      resolve();
    };
    const changed = () => {
      if (container.controller) done();
    };
    const timer = setTimeout(done, CONTROL_GRACE_MS);
    container.addEventListener("controllerchange", changed);
    changed();
    void ready.catch(done);
  });
}

/** How long a reload waits for the new worker; without it the page still loads, past the old worker's cache. */
const TAKE_OVER_MS = 8_000;

/** The worker of `registration` that waits, once a newer one finished installing; `undefined` when there is none. */
async function waitingWorker(registration: ServiceWorkerRegistration): Promise<ServiceWorker | undefined> {
  await registration.update();
  const { installing } = registration;
  if (installing !== null) {
    await new Promise<void>((resolve) => {
      const changed = () => {
        if (installing.state !== "installing") resolve();
      };
      installing.addEventListener("statechange", changed);
      changed();
    });
  }
  return registration.waiting ?? undefined;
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
  let controlled: Promise<void> | undefined;
  const recaptured = new Set<string>();
  const captureEarly = (url: string) => {
    // Browsers disagree on how to label imported modules. Only the server can attest these are declared JS.
    const resources = performance.getEntriesByType("resource");
    const batch: string[] = [];
    for (const path of timedWidgetPaths(window.location.origin, url, resources)) {
      if (recaptured.size >= CAPTURE_WIDGET_PATH_LIMIT) break;
      if (recaptured.has(path)) continue;
      recaptured.add(path);
      batch.push(path);
    }
    if (batch.length > 0) {
      void ready
        .then((registration) => registration.active?.postMessage({ type: CAPTURE_WIDGET_PATHS, paths: batch }))
        .catch(() => undefined);
    }
  };
  return {
    importWidget: async (url) => {
      if (liveWidgetModulePath(url) === undefined || container.controller) return import(url);
      controlled ??= controllerGate(container, ready);
      await controlled;
      const early = !container.controller;
      const module: unknown = await import(url);
      if (early) {
        // The slow-install case never delays displaying a working widget a second time.
        void Promise.resolve()
          .then(() => captureEarly(url))
          .catch(() => undefined);
      }
      return module;
    },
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
    takeOver: async () => {
      const late = new Promise<void>((resolve) => setTimeout(resolve, TAKE_OVER_MS));
      const taken = ready
        .then(waitingWorker)
        .then((worker) => worker?.postMessage({ type: TAKE_OVER }))
        .catch(() => undefined);
      await Promise.race([taken, late]);
    },
    pushManager: async () => {
      const registration = await ready;
      return "pushManager" in registration ? registration.pushManager : undefined;
    },
  };
}
