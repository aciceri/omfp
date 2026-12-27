/** L1: the service worker's push and press handling (`src/sw.ts`) over a fake worker scope. */

import { describe, expect, test } from "bun:test";
import {
  chooseClient,
  installServiceWorker,
  NOTIFICATION_CLICK,
  NOTIFICATION_ICON,
  type PressedNotification,
  parsePushMessage,
  TAKE_OVER,
  type WorkerClient,
  type WorkerScope,
} from "../src/sw.ts";
import { CAPTURE_WIDGET_PATHS } from "../src/view/offline-widget.ts";

const ORIGIN = "https://omfp.example";

type Listener = (event: never) => void;

/** A worker scope that records what it shows, focuses, posts and opens; `fire` dispatches an event and awaits it. */
function fakeScope(urls: readonly string[], shell?: Parameters<typeof installServiceWorker>[1], hasActive = false) {
  let skipped = 0;
  let claimed = 0;
  const shown: Array<[string, NotificationOptions]> = [];
  const opened: string[] = [];
  const log: string[] = [];
  const clients: WorkerClient[] = urls.map((url) => ({
    url: `${ORIGIN}${url}`,
    focus: async () => {
      log.push(`focus ${url}`);
    },
    postMessage: (message) => log.push(`post ${url} ${JSON.stringify(message)}`),
  }));
  const listeners = new Map<string, Listener>();
  const scope: WorkerScope = {
    location: { origin: ORIGIN },
    registration: {
      active: hasActive ? {} : null,
      showNotification: async (title, options) => {
        shown.push([title, options]);
      },
    },
    clients: {
      matchAll: async () => clients,
      openWindow: async (url) => {
        opened.push(url);
      },
      claim: async () => {
        claimed += 1;
      },
    },
    skipWaiting: async () => {
      skipped += 1;
    },
    addEventListener: (type: string, listener: Listener) => {
      listeners.set(type, listener);
    },
  };
  installServiceWorker(scope, shell);
  const fire = async (type: string, event: object) => {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)?.({ ...event, waitUntil: (promise: Promise<unknown>) => waits.push(promise) } as never);
    await Promise.all(waits);
  };
  const push = (text: string) => fire("push", { data: { text: () => text } });
  const press = (tag: string, data: unknown) => {
    const notification: PressedNotification = { tag, data, close: () => log.push(`close ${tag}`) };
    return fire("notificationclick", { notification });
  };
  return { shown, opened, log, push, press, fire, skipped: () => skipped, claimed: () => claimed };
}

describe("the service worker", () => {
  // spec: UI-1600
  test("keeps the active worker if a new release is not ready, but lets the first worker retry later", async () => {
    const shell = {
      warm: async () => false,
      hasPreviousRelease: async () => true,
      clean: async () => {},
      respond: () => undefined,
      capture: async () => {},
    };
    const update = fakeScope([], shell, true);
    await expect(update.fire("install", {})).rejects.toThrow("Could not warm the new app shell");
    expect(update.skipped()).toBe(0);
    const first = fakeScope([], shell);
    await first.fire("install", {});
    expect(first.skipped()).toBe(1);
    const notificationOnly = fakeScope([], { ...shell, hasPreviousRelease: async () => false }, true);
    await notificationOnly.fire("install", {});
    expect(notificationOnly.skipped()).toBe(1);
  });

  // spec: UI-1604
  test("a successful upgrade waits for the old documents to close before cleaning their release", async () => {
    let cleaned = 0;
    const shell = {
      warm: async () => true,
      hasPreviousRelease: async () => true,
      clean: async () => {
        cleaned += 1;
      },
      respond: () => undefined,
      capture: async () => {},
    };
    const update = fakeScope(["/app/alpha/reader"], shell, true);
    await update.fire("install", {});
    expect([update.skipped(), update.claimed(), cleaned]).toEqual([0, 0, 0]);

    // The browser activates the waiting worker only when no clients use the old worker.
    await update.fire("activate", {});
    expect([update.skipped(), update.claimed(), cleaned]).toEqual([0, 0, 1]);

    const first = fakeScope(["/"], { ...shell, hasPreviousRelease: async () => false });
    await first.fire("install", {});
    await first.fire("activate", {});
    expect([first.skipped(), first.claimed(), cleaned]).toEqual([1, 1, 2]);
  });

  // spec: UI-1601
  test("only accepts same-origin early widget capture messages", async () => {
    const observed: unknown[] = [];
    const scope = fakeScope([], {
      warm: async () => true,
      hasPreviousRelease: async () => false,
      clean: async () => {},
      respond: () => undefined,
      capture: async (paths) => {
        observed.push(paths);
      },
    });
    const data = { type: CAPTURE_WIDGET_PATHS, paths: ["/widgets/scope/file"] };
    await scope.fire("message", { origin: "https://other.invalid", data });
    await scope.fire("message", { origin: ORIGIN, data: { ...data, type: "unrelated" } });
    await scope.fire("message", { origin: ORIGIN, data });
    expect(observed).toEqual([data.paths]);
  });
  // spec: UI-1011
  test("a push shows its title and body with its tag, the app's icon, and where a press goes", async () => {
    const worker = fakeScope([]);
    await worker.push(
      JSON.stringify({ title: "checkout", body: "needs you", tag: "t1", url: "/#thread=t1", threadId: "t1" }),
    );
    await worker.push(JSON.stringify({ title: "Build", body: "is green" }));
    // Not a message of the daemon: nothing to show.
    await worker.push("not json");
    await worker.push(JSON.stringify({ title: "no body" }));
    expect(worker.shown).toEqual([
      [
        "checkout",
        { body: "needs you", tag: "t1", icon: NOTIFICATION_ICON, data: { url: "/#thread=t1", threadId: "t1" } },
      ],
      ["Build", { body: "is green", icon: NOTIFICATION_ICON, data: {} }],
    ]);
    expect(parsePushMessage(JSON.stringify({ title: "a", body: "b", tag: 3, extra: "x" }))).toEqual({
      title: "a",
      body: "b",
    });
  });

  // spec: UI-1012
  test("a press focuses a window that is no view's app and tells it; with none it opens the url", async () => {
    const worker = fakeScope(["/app/Home/messages", "/"]);
    await worker.press("t1", { threadId: "t1", url: "/#thread=t1" });
    expect(worker.log).toEqual([
      "close t1",
      `post / ${JSON.stringify({ type: NOTIFICATION_CLICK, tag: "t1", threadId: "t1", url: "/#thread=t1" })}`,
      "focus /",
    ]);
    expect(worker.opened).toEqual([]);

    const apps = fakeScope(["/app/Home/messages"]);
    await apps.press("t1", { threadId: "t1", url: "/#thread=t1" });
    // A window's own notice carries its thread, no url: the new window opens on the thread.
    await apps.press("notice-4", { tag: "notice-4", threadId: "t 2" });
    await apps.press("x", {});
    expect(apps.opened).toEqual(["/#thread=t1", "/#thread=t%202", "/"]);
    expect(apps.log).toEqual(["close t1", "close notice-4", "close x"]);

    // The `/kit` gallery has no notifications: never the window a press goes to.
    const gallery = fakeScope(["/kit", "/kit/"]);
    await gallery.press("t1", { threadId: "t1" });
    expect([gallery.opened, gallery.log]).toEqual([["/#thread=t1"], ["close t1"]]);
  });

  // spec: UI-1012
  test("a press going to a view's app focuses a window of that app, else opens it", async () => {
    const worker = fakeScope(["/", "/app/Home/other", "/app/Home/messages"]);
    await worker.press("chat", { url: "/app/Home/messages" });
    expect(worker.log).toEqual([
      "close chat",
      `post /app/Home/messages ${JSON.stringify({ type: NOTIFICATION_CLICK, tag: "chat", url: "/app/Home/messages" })}`,
      "focus /app/Home/messages",
    ]);

    const elsewhere = fakeScope(["/", "/app/Home/other"]);
    await elsewhere.press("chat", { url: "/app/Home/messages" });
    expect(elsewhere.opened).toEqual(["/app/Home/messages"]);

    // A window's own notice (UI-1014) carries its tag in its data.
    const own = fakeScope(["/"]);
    await own.press("notice-3", { tag: "notice-3", threadId: "t2" });
    expect(own.log[1]).toBe(`post / ${JSON.stringify({ type: NOTIFICATION_CLICK, tag: "notice-3", threadId: "t2" })}`);
  });

  // spec: UI-1012
  test("client choice: the first matching window, a view's app by its path and the paths below it", () => {
    const clients = ["/app/Home/messagesX", "/app/Home/messages/", "/"].map((path) => ({ url: `${ORIGIN}${path}` }));
    expect(chooseClient(clients, "/app/Home/messages?name=Chat", ORIGIN)?.url).toBe(`${ORIGIN}/app/Home/messages/`);
    expect(chooseClient(clients, undefined, ORIGIN)?.url).toBe(`${ORIGIN}/`);
    expect(chooseClient(clients.slice(0, 2), "/", ORIGIN)).toBeUndefined();
  });

  // spec: UI-1702
  test("client choice: standalone apps only take notifications targeting their standalone view", () => {
    const paths = [
      "/app/Home/web?full=1&standalone=1",
      "/app/Home/web?name=Web&full=1",
      "/app/Home/other?standalone=1",
    ];
    const clients = paths.map((path) => ({ url: `${ORIGIN}${path}` }));
    expect(chooseClient(clients, "/#thread=t1", ORIGIN)?.url).toBe(ORIGIN + paths[1]);
    expect(chooseClient(clients, "/app/Home/web", ORIGIN)?.url).toBe(ORIGIN + paths[1]);
    expect(chooseClient(clients, "/app/Home/web?name=Web&standalone=1", ORIGIN)?.url).toBe(ORIGIN + paths[0]);
    expect(chooseClient(clients.slice(1), "/app/Home/web?standalone=1", ORIGIN)).toBeUndefined();
  });

  // spec: UI-1021
  test("client choice: a full app takes what an ordinary window takes, a plain view's app does not", () => {
    const clients = (paths: readonly string[]) => paths.map((path) => ({ url: `${ORIGIN}${path}` }));
    const all = clients(["/app/Home/web?name=Web", "/app/Home/web?name=Web&full=1", "/kit", "/"]);
    expect(chooseClient(all, undefined, ORIGIN)?.url).toBe(`${ORIGIN}/app/Home/web?name=Web&full=1`);
    expect(chooseClient(all, "/#thread=t1", ORIGIN)?.url).toBe(`${ORIGIN}/app/Home/web?name=Web&full=1`);
    expect(chooseClient(clients(["/app/Home/web?name=Web", "/kit"]), undefined, ORIGIN)).toBeUndefined();
  });
});

// spec: UI-1871
test("a waiting worker takes over when a window of the app asks before its reload", async () => {
  const shell = {
    warm: async () => true,
    clean: async () => {},
    hasPreviousRelease: async () => true,
    respond: () => undefined,
    capture: async () => {},
  };
  const { fire, skipped } = fakeScope([], shell, true);
  await fire("install", {});
  await fire("message", { origin: "https://other.example", data: { type: TAKE_OVER } });
  expect(skipped()).toBe(0);
  await fire("message", { origin: ORIGIN, data: { type: TAKE_OVER } });
  expect(skipped()).toBe(1);
});
