/**
 * The service worker, `/sw.js` with scope `/` (UI-1011, UI-1012), built unhashed into `dist/` by build.ts and
 * registered by the browsers' windows, never the desktop app's (`frame/service-worker.ts`, UI-1013). It shows the
 * daemon's Web Push messages (`{ title, body, tag?, url?, threadId? }`) as system notifications, and on a press focuses
 * a matching window of the app (possibly a view's app; UI-1021, UI-1702) and tells it what was pressed
 * (`omfp-notification-click`); with no such window it opens `url` (else the thread or `/`). The
 * windows' own notifications shown through it (Chrome on Android, UI-1014) come back the same way. It also serves
 * the verified browser release shell, built assets and previously loaded widget modules (UI-1600, UI-1601).
 *
 * The root tsconfig has the DOM library, not WebWorker: the worker scope is typed by the minimal interfaces below, and
 * the logic is plain functions over them, which the bun tests drive with fakes. {@link installServiceWorker} runs only
 * in a worker; the app imports this module for the message's shape.
 */

import { viewAppMode } from "../index-html.ts";
import { isObject } from "./sdk/json.ts";
import { createShellCache, type ShellRelease } from "./shell-cache.ts";
import { CAPTURE_WIDGET_PATHS } from "./view/offline-widget.ts";

// Defined only in the worker bundle, not the page bundle that also imports notification message helpers.
declare const __OMFP_OFFLINE_RELEASE__: ShellRelease;

/** The `type` of the message a window gets when one of the app's notifications is pressed. */
export const NOTIFICATION_CLICK = "omfp-notification-click";

/** The `type` of the message a window sends a waiting worker before it reloads onto the worker's release (UI-1871). */
export const TAKE_OVER = "omfp-take-over";

/** The icon of the notifications it shows (the installed app's). */
export const NOTIFICATION_ICON = "/app-icon-192.png";

/** A Web Push message of the daemon. */
export interface PushMessage {
  readonly title: string;
  readonly body: string;
  readonly tag?: string;
  /** Where a press goes: a path of the UI. */
  readonly url?: string;
  /** The thread it is about: a press selects it. */
  readonly threadId?: string;
}

/** What an app notification carries (`Notification.data`). */
export interface NotificationTarget {
  readonly threadId?: string;
  readonly url?: string;
  /** The window's own notice the notification shows (UI-1014). */
  readonly tag?: string;
  /** Which notification of which window it is (UI-1014): a window runs a press's click only for its own. */
  readonly id?: string;
}

/** The message a window gets when a notification is pressed. */
export interface NotificationClick extends NotificationTarget {
  readonly type: typeof NOTIFICATION_CLICK;
}

/** The string fields of `value` among `keys`, the others left out. */
function strings<K extends string>(
  value: Readonly<Record<string, unknown>>,
  keys: readonly K[],
): { [key in K]?: string } {
  const picked: { [key in K]?: string } = {};
  for (const key of keys) {
    const field = value[key];
    if (typeof field === "string") {
      picked[key] = field;
    }
  }
  return picked;
}

/** The push message in a push's text; `undefined` when it is not one. */
export function parsePushMessage(text: string): PushMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(value) || typeof value.title !== "string" || typeof value.body !== "string") {
    return undefined;
  }
  return { title: value.title, body: value.body, ...strings(value, ["tag", "url", "threadId"]) };
}

/** `showNotification`'s arguments for a push message. */
export function pushNotification(message: PushMessage): { title: string; options: NotificationOptions } {
  const data: NotificationTarget = {
    ...(message.url === undefined ? {} : { url: message.url }),
    ...(message.threadId === undefined ? {} : { threadId: message.threadId }),
  };
  return {
    title: message.title,
    options: {
      body: message.body,
      ...(message.tag === undefined ? {} : { tag: message.tag }),
      icon: NOTIFICATION_ICON,
      data,
    },
  };
}

/** What a notification's `data` says, as far as it holds the app's fields. */
export function notificationTarget(data: unknown): NotificationTarget {
  return isObject(data) ? strings(data, ["threadId", "url", "tag", "id"]) : {};
}

/** Whether `message` (a window's `message` event's data) is a notification press. */
export function isNotificationClick(message: unknown): message is NotificationClick {
  return isObject(message) && message.type === NOTIFICATION_CLICK;
}

const APP_PREFIX = "/app/";

/** The path of a URL of the UI, `/`-less at its end (but `/` itself). */
function pathOf(url: URL): string {
  const path = url.pathname;
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/**
 * The window a press of a notification going to `url` focuses: with a view's app path (`/app/…`), one at or under that
 * path with the same standalone flag (UI-1702); else one that is no view's app, or a full one (`?full=1`, which
 * shows every thread, UI-1021), and not the `/kit` gallery. The first such in `clients`, which the browser lists
 * the most recently focused first.
 */
export function chooseClient<C extends { readonly url: string }>(
  clients: readonly C[],
  url: string | undefined,
  origin: string,
): C | undefined {
  const target = url === undefined ? undefined : new URL(url, origin);
  const targetPath = target === undefined ? undefined : pathOf(target);
  if (target !== undefined && targetPath?.startsWith(APP_PREFIX)) {
    const standalone = viewAppMode(target.searchParams) === "standalone";
    return clients.find((client) => {
      const candidate = new URL(client.url, origin);
      const path = pathOf(candidate);
      return (
        (path === targetPath || path.startsWith(`${targetPath}/`)) &&
        (viewAppMode(candidate.searchParams) === "standalone") === standalone
      );
    });
  }
  return clients.find((client) => {
    const candidate = new URL(client.url, origin);
    const path = pathOf(candidate);
    return (viewAppMode(candidate.searchParams) === "full" || !`${path}/`.startsWith(APP_PREFIX)) && path !== "/kit";
  });
}

/** A window of the app, as the worker sees it. */
export interface WorkerClient {
  readonly url: string;
  focus(): Promise<unknown>;
  postMessage(message: unknown): void;
}

/** A pressed notification. */
export interface PressedNotification {
  readonly tag: string;
  readonly data: unknown;
  close(): void;
}

/** What the worker uses of its global scope. */
export interface WorkerScope {
  readonly location: { readonly origin: string };
  readonly registration: {
    readonly active?: unknown;
    showNotification(title: string, options: NotificationOptions): Promise<void>;
  };
  readonly clients: {
    matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<readonly WorkerClient[]>;
    openWindow(url: string): Promise<unknown>;
    claim(): Promise<void>;
  };
  skipWaiting(): Promise<void>;
  addEventListener(type: "install", listener: (event: { waitUntil(promise: Promise<unknown>): void }) => void): void;
  addEventListener(type: "activate", listener: (event: { waitUntil(promise: Promise<unknown>): void }) => void): void;
  addEventListener(
    type: "fetch",
    listener: (event: {
      readonly request: Request;
      respondWith(response: Promise<Response>): void;
      waitUntil(promise: Promise<unknown>): void;
    }) => void,
  ): void;
  addEventListener(
    type: "message",
    listener: (event: {
      readonly origin: string;
      readonly data: unknown;
      waitUntil(promise: Promise<unknown>): void;
    }) => void,
  ): void;
  addEventListener(
    type: "push",
    listener: (event: { readonly data: { text(): string } | null; waitUntil(promise: Promise<unknown>): void }) => void,
  ): void;
  addEventListener(
    type: "notificationclick",
    listener: (event: {
      readonly notification: PressedNotification;
      waitUntil(promise: Promise<unknown>): void;
    }) => void,
  ): void;
}

/** Shows the push message in `text`; nothing for one that is not. */
export async function showPush(scope: Pick<WorkerScope, "registration">, text: string): Promise<void> {
  const message = parsePushMessage(text);
  if (message === undefined) {
    return;
  }
  const { title, options } = pushNotification(message);
  await scope.registration.showNotification(title, options);
}

/** A press: focuses the window {@link chooseClient} picks and tells it, else opens the notification's `url` (else `/`). */
export async function pressNotification(
  scope: Pick<WorkerScope, "clients" | "location">,
  notification: PressedNotification,
): Promise<void> {
  notification.close();
  const target = notificationTarget(notification.data);
  const windows = await scope.clients.matchAll({ type: "window", includeUncontrolled: true });
  const client = chooseClient(windows, target.url, scope.location.origin);
  if (client === undefined) {
    // No window: one on the notification's page, else on its thread, else the app.
    await scope.clients.openWindow(
      target.url ?? (target.threadId === undefined ? "/" : `/#thread=${encodeURIComponent(target.threadId)}`),
    );
    return;
  }
  const message: NotificationClick = {
    type: NOTIFICATION_CLICK,
    tag: target.tag ?? notification.tag,
    ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
    ...(target.url === undefined ? {} : { url: target.url }),
    ...(target.id === undefined ? {} : { id: target.id }),
  };
  client.postMessage(message);
  await client.focus();
}

/** Installs the first cache promptly; an update leaves open documents with their own worker (UI-1604). */
export function installServiceWorker(scope: WorkerScope, shell?: ReturnType<typeof createShellCache>): void {
  scope.addEventListener("install", (event) =>
    event.waitUntil(
      (shell?.warm() ?? Promise.resolve(true)).then(async (ready) => {
        if (scope.registration.active && (await shell?.hasPreviousRelease())) {
          if (!ready) throw new Error("Could not warm the new app shell");
          // The browser keeps this worker waiting until documents using the old release are gone.
          return;
        }
        // First installs and notification-only predecessors can start serving the shell immediately.
        await scope.skipWaiting();
      }),
    ),
  );
  scope.addEventListener("activate", (event) =>
    event.waitUntil(
      (async () => {
        // On an upgrade, don't take over any still-uncontrolled documents from the old release either.
        const upgrading = await shell?.hasPreviousRelease();
        await shell?.clean();
        if (!upgrading) await scope.clients.claim();
      })(),
    ),
  );
  if (shell !== undefined) {
    scope.addEventListener("fetch", (event) => {
      const response = shell.respond(event.request, (promise) => event.waitUntil(promise));
      if (response !== undefined) event.respondWith(response);
    });
    scope.addEventListener("message", (event) => {
      const { data } = event;
      if (event.origin === scope.location.origin && isObject(data) && data.type === TAKE_OVER)
        event.waitUntil(scope.skipWaiting());
      if (
        event.origin === scope.location.origin &&
        isObject(data) &&
        data.type === CAPTURE_WIDGET_PATHS &&
        Array.isArray(data.paths)
      )
        event.waitUntil(shell.capture(data.paths));
    });
  }
  scope.addEventListener("push", (event) => {
    if (event.data !== null) {
      event.waitUntil(showPush(scope, event.data.text()));
    }
  });
  scope.addEventListener("notificationclick", (event) => event.waitUntil(pressNotification(scope, event.notification)));
}

if ("ServiceWorkerGlobalScope" in globalThis) {
  // The worker's global scope is a `WorkerScope` (see the module comment).
  const scope = globalThis as unknown as WorkerScope;
  const shell = createShellCache(scope.location.origin, __OMFP_OFFLINE_RELEASE__, globalThis.caches, (request, init) =>
    fetch(request, init),
  );
  installServiceWorker(scope, shell);
}
