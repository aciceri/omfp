/**
 * Web Push for this browser (UI-1015, UI-1016): where the service worker's registration has a push manager, the user
 * allowed notifications and did not turn push off here (`:push off`, kept in `localStorage`), the window subscribes
 * with the daemon's VAPID key (`push.key`) and hands the subscription to the daemon (`push.subscribe`) on each
 * connection; the daemon replaces a known endpoint, so this is idempotent. A subscription made with another key (a new
 * daemon store) is dropped and made again. `:push off` unsubscribes the browser and the daemon. The browser's APIs are
 * injected ({@link PushBrowser}) so tests drive them with fakes.
 */

import type { SdkClient } from "../sdk/index.ts";
import { strings } from "../strings/index.ts";
import type { WorkerNotifications } from "./service-worker.ts";

/** `localStorage` key: `"1"` while push is turned off on this browser. */
export const PUSH_OFF_KEY = "omfp.push.off";

/** A push subscription, as the window uses it. */
export interface PushSubscriptionPort {
  readonly endpoint: string;
  readonly options: { readonly applicationServerKey: ArrayBuffer | null };
  toJSON(): PushSubscriptionJSON;
  unsubscribe(): Promise<boolean>;
}

/** The service worker registration's push manager, as the window uses it. */
export interface PushManagerPort {
  getSubscription(): Promise<PushSubscriptionPort | null>;
  subscribe(options: PushSubscriptionOptionsInit): Promise<PushSubscriptionPort>;
}

/** What push needs of the browser. */
export interface PushBrowser {
  /** The push manager once the service worker is active; `undefined` where the browser has none. */
  pushManager(): Promise<PushManagerPort | undefined>;
  permission(): NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  /** Calls `listener` when the notification permission changes; returns its removal. */
  onPermissionChange(listener: () => void): () => void;
  readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | undefined;
  /** What the device is, for `push.devices` (the user agent). */
  readonly label: string;
}

/**
 * Push on this browser: `on` (subscribed), `off` (turned off here), `unsupported` (no Web Push), `blocked`
 * (notifications denied), `unasked` (notifications not allowed yet).
 */
export type PushState = "on" | "off" | "unsupported" | "blocked" | "unasked";

type Calls = Pick<SdkClient, "call">;

/** The bytes of unpadded base64url. */
function base64UrlBytes(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(
    text
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(Math.ceil(text.length / 4) * 4, "="),
  );
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function sameBytes(buffer: ArrayBuffer | null, bytes: Uint8Array): boolean {
  if (buffer === null || buffer.byteLength !== bytes.length) {
    return false;
  }
  const other = new Uint8Array(buffer);
  return bytes.every((byte, index) => other[index] === byte);
}

/**
 * One push operation at a time on this page: `:push off` while a synchronization awaits the daemon runs after it, so
 * it removes the subscription that synchronization made instead of being undone by it.
 */
let pending: Promise<unknown> = Promise.resolve();

function serial<T>(run: () => Promise<T>): Promise<T> {
  const result = pending.then(run, run);
  // The queue only keeps the order: the caller gets `result` and its failure.
  pending = result.catch(() => undefined);
  return result;
}

/** Subscribes this browser and tells the daemon, unless push is off here, unsupported or not allowed. */
export function syncPush(browser: PushBrowser, client: Calls): Promise<PushState> {
  return serial(() => sync(browser, client));
}

async function sync(browser: PushBrowser, client: Calls): Promise<PushState> {
  if (browser.storage?.getItem(PUSH_OFF_KEY) === "1") {
    return "off";
  }
  const manager = await browser.pushManager();
  if (manager === undefined) {
    return "unsupported";
  }
  const permission = browser.permission();
  if (permission !== "granted") {
    return permission === "denied" ? "blocked" : "unasked";
  }
  const key = base64UrlBytes((await client.call("push.key", {})).publicKey);
  let subscription = await manager.getSubscription();
  if (subscription !== null && !sameBytes(subscription.options.applicationServerKey, key)) {
    const { endpoint } = subscription;
    await subscription.unsubscribe();
    await client.call("push.unsubscribe", { endpoint });
    subscription = null;
  }
  subscription ??= await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const keys = subscription.toJSON().keys;
  const p256dh = keys?.p256dh;
  const auth = keys?.auth;
  if (p256dh === undefined || auth === undefined) {
    throw new Error(strings.shell.push.noKeys);
  }
  await client.call("push.subscribe", {
    endpoint: subscription.endpoint,
    keys: { p256dh, auth },
    label: browser.label,
  });
  return "on";
}

/** `:push on`: push no longer off here; asks for the permission when not asked yet, then subscribes. */
export function turnPushOn(browser: PushBrowser, client: Calls): Promise<PushState> {
  return serial(async () => {
    browser.storage?.removeItem(PUSH_OFF_KEY);
    if (browser.permission() === "default") {
      await browser.requestPermission();
    }
    return sync(browser, client);
  });
}

/** `:push off`: off here from now on; the browser's subscription goes, and the daemon forgets it. */
export function turnPushOff(browser: PushBrowser, client: Calls): Promise<PushState> {
  // Off at once, so a synchronization starting meanwhile subscribes nothing.
  browser.storage?.setItem(PUSH_OFF_KEY, "1");
  return serial(async () => {
    const subscription = await (await browser.pushManager())?.getSubscription();
    if (subscription !== undefined && subscription !== null) {
      const { endpoint } = subscription;
      // The browser first: it gets nothing from here on, even when the daemon cannot be told (it drops the endpoint
      // at its next push, which the push service refuses).
      await subscription.unsubscribe();
      await client.call("push.unsubscribe", { endpoint });
    }
    return "off" as const;
  });
}

/** The browser's push, through the service worker; `undefined` without one (the desktop window) or notifications. */
export function browserPush(
  worker: WorkerNotifications | undefined,
  storage: PushBrowser["storage"],
): PushBrowser | undefined {
  if (worker === undefined || typeof Notification === "undefined") {
    return undefined;
  }
  return {
    pushManager: () => worker.pushManager(),
    permission: () => Notification.permission,
    requestPermission: () => Notification.requestPermission(),
    onPermissionChange: (listener) => {
      let status: PermissionStatus | undefined;
      let removed = false;
      navigator.permissions.query({ name: "notifications" }).then(
        (found) => {
          if (!removed) {
            status = found;
            found.addEventListener("change", listener);
          }
        },
        () => undefined,
      );
      return () => {
        removed = true;
        status?.removeEventListener("change", listener);
      };
    },
    storage,
    label: navigator.userAgent,
  };
}
