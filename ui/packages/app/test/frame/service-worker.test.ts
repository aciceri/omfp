/**
 * L1: the page's side of the service worker: who registers it (UI-1013), and the notification port's fallback to it
 * where `new Notification` throws, whose presses come back as the worker's messages (UI-1014, UI-1020).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { browserNotifications } from "../../src/frame/notifications.ts";
import { registerServiceWorker, type WorkerNotifications } from "../../src/frame/service-worker.ts";
import type { Notice } from "../../src/sdk/index.ts";
import {
  NOTIFICATION_CLICK,
  NOTIFICATION_ICON,
  type NotificationClick,
  type NotificationTarget,
  TAKE_OVER,
} from "../../src/sw.ts";

/** A `navigator.serviceWorker` that records registrations and whose registration shows notifications into `shown`. */
class FakeContainer extends EventTarget {
  readonly registered: Array<[string, RegistrationOptions | undefined]> = [];
  readonly shown: Array<[string, NotificationOptions | undefined]> = [];
  readonly ready = Promise.resolve({
    showNotification: async (title: string, options?: NotificationOptions) => {
      this.shown.push([title, options]);
    },
  });

  register(url: string, options?: RegistrationOptions): Promise<unknown> {
    this.registered.push([url, options]);
    return Promise.resolve({});
  }

  /** The worker reports a press (`client.postMessage`). */
  press(message: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: message }));
  }
}

const asContainer = (container: FakeContainer) => container as unknown as ServiceWorkerContainer;

const notice = (id: number, request: Partial<Notice> = {}): Notice => ({
  id,
  tone: "info",
  title: "Build",
  body: "is green",
  ...request,
});

/** A worker whose `show` records into `shown` and whose presses the test sends. */
function fakeWorker() {
  const shown: Array<[string, NotificationOptions]> = [];
  const listeners = new Set<(click: NotificationClick) => void>();
  const worker: WorkerNotifications = {
    show: async (title, options) => {
      shown.push([title, options]);
    },
    onClick: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    pushManager: async () => undefined,
    takeOver: async () => {},
  };
  const press = (target: NotificationTarget) => {
    for (const listener of listeners) {
      listener({ type: NOTIFICATION_CLICK, ...target });
    }
  };
  return { worker, shown, press };
}

/** Installs a `Notification` whose constructor throws, like Chrome on Android's, or records like a desktop's. */
function installNotification(throws: boolean): Array<[string, NotificationOptions | undefined]> {
  const constructed: Array<[string, NotificationOptions | undefined]> = [];
  class FakeNotification {
    static permission: NotificationPermission = "granted";
    static requestPermission = async () => "granted" as const;
    onclick: (() => void) | null = null;
    constructor(title: string, options?: NotificationOptions) {
      if (throws) {
        throw new TypeError("Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.");
      }
      constructed.push([title, options]);
    }
    close(): void {}
  }
  Reflect.set(globalThis, "Notification", FakeNotification);
  return constructed;
}

const original: unknown = Reflect.get(globalThis, "Notification");
afterEach(() => {
  Reflect.set(globalThis, "Notification", original);
});

describe("the service worker in the page", () => {
  // spec: UI-1013
  test("a browser's window registers /sw.js for the whole UI; the desktop window and insecure origins do not", async () => {
    const browser = new FakeContainer();
    const worker = registerServiceWorker({ serviceWorker: asContainer(browser), desktop: false });
    expect(browser.registered).toEqual([["/sw.js", { scope: "/" }]]);
    await worker?.show("Build", { body: "is green" });
    expect(browser.shown).toEqual([["Build", { body: "is green" }]]);
    const clicks: NotificationClick[] = [];
    const stop = worker?.onClick((click) => clicks.push(click));
    browser.press({ type: "other" });
    browser.press({ type: NOTIFICATION_CLICK, threadId: "t1" });
    stop?.();
    browser.press({ type: NOTIFICATION_CLICK, threadId: "t2" });
    expect(clicks).toEqual([{ type: NOTIFICATION_CLICK, threadId: "t1" }]);

    const desktop = new FakeContainer();
    expect(registerServiceWorker({ serviceWorker: asContainer(desktop), desktop: true })).toBeUndefined();
    expect(desktop.registered).toEqual([]);
    expect(registerServiceWorker({ serviceWorker: undefined, desktop: false })).toBeUndefined();
  });

  // spec: UI-1871
  test("before a reload the newest worker is fetched, installed and told to take over", async () => {
    const posted: unknown[] = [];
    const installing = Object.assign(new EventTarget(), { state: "installing" });
    const registration = {
      installing: null as typeof installing | null,
      waiting: null as { postMessage(message: unknown): void } | null,
      update: async () => {
        registration.installing = installing;
        queueMicrotask(() => {
          installing.state = "installed";
          registration.waiting = { postMessage: (message) => posted.push(message) };
          installing.dispatchEvent(new Event("statechange"));
        });
      },
    };
    const container = Object.assign(new FakeContainer(), { ready: Promise.resolve(registration) });
    const worker = registerServiceWorker({ serviceWorker: asContainer(container as never), desktop: false });
    await worker?.takeOver();
    expect(posted).toEqual([{ type: TAKE_OVER }]);
    // A worker that cannot be reached does not hold the reload.
    registration.update = () => Promise.reject(new TypeError("offline"));
    await worker?.takeOver();
    expect(posted).toHaveLength(1);
  });

  // spec: UI-1014
  test("where new Notification throws, the worker shows it; its press runs that notice's click", async () => {
    installNotification(true);
    const { worker, shown, press } = fakeWorker();
    const port = browserNotifications(worker, "p");
    const clicked: string[] = [];
    port?.show(notice(1, { threadId: "t2" }), () => clicked.push("t2"));
    port?.show(notice(2, { url: "/app/Home/messages" }), () => clicked.push("url"));
    await Promise.resolve();
    expect(shown).toEqual([
      [
        "Build",
        { body: "is green", tag: "t2", icon: NOTIFICATION_ICON, data: { id: "p:1", tag: "t2", threadId: "t2" } },
      ],
      [
        "Build",
        {
          body: "is green",
          tag: "notice-2",
          icon: NOTIFICATION_ICON,
          data: { id: "p:2", tag: "notice-2", url: "/app/Home/messages" },
        },
      ],
    ]);
    const others: NotificationTarget[] = [];
    port?.onWorkerClick?.((target) => others.push(target));
    press({ id: "p:2", tag: "notice-2", url: "/app/Home/messages" });
    press({ id: "p:1", tag: "t2", threadId: "t2" });
    expect(clicked).toEqual(["url", "t2"]);
    expect(others).toEqual([]);
  });

  // spec: UI-1014, UI-1020
  test("a press is matched by notification, not by tag: a newer notice with the tag replaces the older one's click", () => {
    installNotification(true);
    const { worker, press } = fakeWorker();
    const port = browserNotifications(worker, "p");
    const clicked: string[] = [];
    const others: NotificationTarget[] = [];
    port?.onWorkerClick?.((target) => others.push(target));
    port?.show(notice(1, { tag: "deploy", threadId: "t1" }), () => clicked.push("first"));
    // A push (or another window's notification) with the same tag goes by what it carries.
    press({ tag: "deploy", threadId: "t2" });
    press({ id: "q:1", tag: "deploy", threadId: "t3" });
    port?.show(notice(2, { tag: "deploy", threadId: "t4" }), () => clicked.push("second"));
    // The replaced notification's press runs nothing of this window's: it went with its notification.
    press({ id: "p:1", tag: "deploy", threadId: "t1" });
    press({ id: "p:2", tag: "deploy", threadId: "t4" });
    expect(clicked).toEqual(["second"]);
    expect(others.map((target) => target.threadId)).toEqual(["t2", "t3", "t1"]);
  });

  // spec: UI-1014
  test("an insecure origin (no crypto.randomUUID) still gets notifications through the worker", () => {
    installNotification(true);
    const { worker, shown } = fakeWorker();
    const uuid = Object.getOwnPropertyDescriptor(crypto, "randomUUID");
    Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
    try {
      browserNotifications(worker)?.show(notice(1), () => {});
    } finally {
      // `randomUUID` lives on the prototype, or the test shadowed an own one.
      Reflect.deleteProperty(crypto, "randomUUID");
      if (uuid !== undefined) {
        Object.defineProperty(crypto, "randomUUID", uuid);
      }
    }
    expect(shown.map(([title]) => title)).toEqual(["Build"]);
  });

  // spec: UI-1020
  test("presses of notifications the window did not show go to its worker-click listeners", () => {
    installNotification(false);
    const { worker, press } = fakeWorker();
    const port = browserNotifications(worker);
    const clicked: string[] = [];
    port?.show(notice(1, { threadId: "t2" }), () => clicked.push("own"));
    const others: NotificationTarget[] = [];
    const stop = port?.onWorkerClick?.((target) => others.push(target));
    press({ tag: "t9", threadId: "t9", url: "/#thread=t9" });
    stop?.();
    press({ tag: "t8", threadId: "t8" });
    expect(others).toEqual([{ tag: "t9", threadId: "t9", url: "/#thread=t9" }]);
    expect(clicked).toEqual([]);
  });

  // spec: UI-1014
  test("where new Notification works, it shows the notice with its tag; no worker needed", () => {
    const constructed = installNotification(false);
    const port = browserNotifications();
    port?.show(notice(4, { tag: "deploy", threadId: "t1" }), () => {});
    port?.show(notice(5), () => {});
    expect(constructed).toEqual([
      ["Build", { body: "is green", tag: "deploy" }],
      ["Build", { body: "is green", tag: "notice-5" }],
    ]);
  });
});
