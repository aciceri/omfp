/** L1/L4: Web Push for this browser (UI-1015, UI-1016) over a fake push manager, registration and client. */

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup } from "@testing-library/react";
import {
  PUSH_OFF_KEY,
  type PushBrowser,
  type PushManagerPort,
  type PushSubscriptionPort,
  syncPush,
  turnPushOff,
  turnPushOn,
} from "../../src/frame/push.ts";
import { PushCommand } from "../../src/frame/push-command.tsx";
import { ERRORS, MESSAGES, SUCCESSES } from "../../src/sdk/index.ts";
import { FakeClient, ManualTimers, renderWithHost, testHost } from "../support/host.tsx";

afterEach(cleanup);

/** The daemon's key (unpadded base64url) and its bytes. */
const KEY = "BAEC_-8";
const KEY_BYTES = [4, 1, 2, 255, 239];
const OTHER_KEY = new Uint8Array([9, 9]).buffer;

/** A push manager whose subscriptions the test sees; `log` records subscribes and unsubscribes. */
class FakePushManager implements PushManagerPort {
  current: PushSubscriptionPort | null = null;
  readonly log: string[] = [];
  #next = 1;

  /** A subscription made with `key` at `endpoint`. */
  subscription(endpoint: string, key: ArrayBuffer): PushSubscriptionPort {
    return {
      endpoint,
      options: { applicationServerKey: key },
      toJSON: () => ({ endpoint, keys: { p256dh: `p-${endpoint}`, auth: `a-${endpoint}` } }),
      unsubscribe: async () => {
        this.log.push(`unsubscribe ${endpoint}`);
        this.current = null;
        return true;
      },
    };
  }

  async getSubscription(): Promise<PushSubscriptionPort | null> {
    return this.current;
  }

  async subscribe(options: PushSubscriptionOptionsInit): Promise<PushSubscriptionPort> {
    const key = options.applicationServerKey;
    const bytes = key instanceof Uint8Array ? [...key] : [];
    this.log.push(`subscribe ${options.userVisibleOnly} ${bytes.join(",")}`);
    this.current = this.subscription(`https://push.example/${this.#next++}`, new Uint8Array(bytes).buffer);
    return this.current;
  }
}

/** A browser with push (unless `manager` is undefined), `permission`, and a `Map`-backed storage. */
function fakeBrowser(manager: FakePushManager | undefined, permission: NotificationPermission = "granted") {
  const stored = new Map<string, string>();
  const permissionListeners = new Set<() => void>();
  const state = { permission, asked: 0 };
  const browser: PushBrowser = {
    pushManager: async () => manager,
    permission: () => state.permission,
    requestPermission: async () => {
      state.asked += 1;
      state.permission = "granted";
      return state.permission;
    },
    onPermissionChange: (listener) => {
      permissionListeners.add(listener);
      return () => permissionListeners.delete(listener);
    },
    storage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => stored.set(key, value),
      removeItem: (key) => stored.delete(key),
    },
    label: "Phone",
  };
  const allow = () => {
    state.permission = "granted";
    for (const listener of permissionListeners) {
      listener();
    }
  };
  return { browser, stored, state, allow };
}

/** A client answering `push.*` at once. */
function pushClient(): FakeClient {
  const client = new FakeClient();
  client.answers.set("push.key", () => ({ publicKey: KEY }));
  client.answers.set("push.subscribe", () => ({}));
  client.answers.set("push.unsubscribe", () => ({}));
  return client;
}

const subscribes = (client: FakeClient) => client.callsTo("push.subscribe").map((call) => call.params);

/** Lets the pending promise chains of a sync settle. */
async function settle(): Promise<void> {
  for (let round = 0; round < 10; round += 1) {
    await Promise.resolve();
  }
}

describe("push subscription", () => {
  // spec: UI-1015
  test("with push, permission and not off, the browser subscribes with the daemon's key and tells the daemon", async () => {
    const manager = new FakePushManager();
    const { browser } = fakeBrowser(manager);
    const client = pushClient();
    expect(await syncPush(browser, client)).toBe("on");
    expect(manager.log).toEqual([`subscribe true ${KEY_BYTES.join(",")}`]);
    const subscribed = {
      endpoint: "https://push.example/1",
      keys: { p256dh: "p-https://push.example/1", auth: "a-https://push.example/1" },
      label: "Phone",
    };
    expect(subscribes(client)).toEqual([subscribed]);

    // Each connection again: the same subscription, sent again (the daemon replaces it).
    expect(await syncPush(browser, client)).toBe("on");
    expect(manager.log).toHaveLength(1);
    expect(subscribes(client)).toEqual([subscribed, subscribed]);
  });

  // spec: UI-1015
  test("a subscription made with another key is dropped, at the daemon too, and made again", async () => {
    const manager = new FakePushManager();
    manager.current = manager.subscription("https://push.example/old", OTHER_KEY);
    const client = pushClient();
    expect(await syncPush(fakeBrowser(manager).browser, client)).toBe("on");
    expect(manager.log).toEqual(["unsubscribe https://push.example/old", `subscribe true ${KEY_BYTES.join(",")}`]);
    expect(client.callsTo("push.unsubscribe").map((call) => call.params)).toEqual([
      { endpoint: "https://push.example/old" },
    ]);
    expect(subscribes(client)).toEqual([
      {
        endpoint: "https://push.example/1",
        keys: { p256dh: "p-https://push.example/1", auth: "a-https://push.example/1" },
        label: "Phone",
      },
    ]);
  });

  // spec: UI-1015
  test("no push, no permission, or push off here: nothing is subscribed", async () => {
    const client = pushClient();
    expect(await syncPush(fakeBrowser(undefined).browser, client)).toBe("unsupported");
    expect(await syncPush(fakeBrowser(new FakePushManager(), "default").browser, client)).toBe("unasked");
    expect(await syncPush(fakeBrowser(new FakePushManager(), "denied").browser, client)).toBe("blocked");
    const off = fakeBrowser(new FakePushManager());
    off.stored.set(PUSH_OFF_KEY, "1");
    expect(await syncPush(off.browser, client)).toBe("off");
    expect(client.calls).toEqual([]);
  });

  // spec: UI-1016
  test("off unsubscribes the browser and the daemon and stays off; on asks for the permission and subscribes", async () => {
    const manager = new FakePushManager();
    const { browser, stored, state } = fakeBrowser(manager, "default");
    const client = pushClient();
    expect(await turnPushOn(browser, client)).toBe("on");
    expect(state.asked).toBe(1);
    expect(await turnPushOff(browser, client)).toBe("off");
    expect(manager.log.at(-1)).toBe("unsubscribe https://push.example/1");
    expect(client.callsTo("push.unsubscribe").map((call) => call.params)).toEqual([
      { endpoint: "https://push.example/1" },
    ]);
    expect(stored.get(PUSH_OFF_KEY)).toBe("1");
    expect(await syncPush(browser, client)).toBe("off");
    expect(manager.current).toBeNull();
    expect(await turnPushOn(browser, client)).toBe("on");
    expect(stored.has(PUSH_OFF_KEY)).toBe(false);
    expect(manager.current?.endpoint).toBe("https://push.example/2");
  });

  // spec: UI-1016
  test("off while a synchronization awaits the daemon's key runs after it and removes what it subscribed", async () => {
    const manager = new FakePushManager();
    const { browser, stored } = fakeBrowser(manager);
    const client = pushClient();
    const key = Promise.withResolvers<{ publicKey: string }>();
    client.answers.set("push.key", () => key.promise);
    const syncing = syncPush(browser, client);
    await settle();
    const off = turnPushOff(browser, client);
    key.resolve({ publicKey: KEY });
    expect([await syncing, await off]).toEqual(["on", "off"]);
    expect(manager.current).toBeNull();
    expect(manager.log.at(-1)).toBe("unsubscribe https://push.example/1");
    expect(client.callsTo("push.unsubscribe").map((call) => call.params)).toEqual([
      { endpoint: "https://push.example/1" },
    ]);
    expect(stored.get(PUSH_OFF_KEY)).toBe("1");
  });
});

describe(":push", () => {
  function setup(browser: PushBrowser | undefined) {
    const test = renderWithHost(
      <PushCommand push={browser} />,
      testHost(pushClient(), { noticeTimers: new ManualTimers() }),
    );
    return test;
  }

  // spec: UI-1015
  test("the window subscribes on each connection and once notifications are allowed", async () => {
    const manager = new FakePushManager();
    const fake = fakeBrowser(manager, "default");
    const { client, flush } = setup(fake.browser);
    await act(settle);
    expect(client.calls).toEqual([]);
    client.connected();
    flush();
    await act(settle);
    expect(client.calls).toEqual([]);
    await act(async () => {
      fake.allow();
      await settle();
    });
    expect(subscribes(client)).toHaveLength(1);
  });

  // spec: UI-1015
  test("a failed automatic subscription is kept in the messages, not shown as a toast", async () => {
    const manager = new FakePushManager();
    const client = new FakeClient();
    client.answers.set("push.key", () => {
      throw new Error("offline");
    });
    const test = renderWithHost(
      <PushCommand push={fakeBrowser(manager).browser} />,
      testHost(client, { noticeTimers: new ManualTimers() }),
    );
    client.connected();
    test.flush();
    await act(settle);
    expect(test.host.window.get(MESSAGES).map((message) => [message.tone, message.text])).toEqual([
      ["error", "Push notifications: offline"],
    ]);
    expect(test.host.window.get(ERRORS)).toEqual([]);
  });

  // spec: UI-1016
  test(":push on, :push off and :push report how push stands on this browser", async () => {
    const manager = new FakePushManager();
    const fake = fakeBrowser(manager, "denied");
    const { host } = setup(fake.browser);
    const run = (args: string[]) => act(async () => host.commands.resolve("push")?.run(args));
    const errors = () => host.window.get(ERRORS).map((error) => error.text);
    const successes = () => host.window.get(SUCCESSES).map((success) => success.text);

    await run([]);
    expect(errors()).toEqual([
      "Notifications are blocked for this site: allow them in the browser's site settings, then :push on",
    ]);
    fake.state.permission = "granted";
    await run(["on"]);
    await run(["off"]);
    await run(["maybe"]);
    expect(successes()).toEqual([
      "Push notifications on for this browser: it gets them while no omfp window has the focus",
      "Push notifications off for this browser",
    ]);
    expect(errors().at(-1)).toBe("Usage: :push [on|off]");
    expect(host.commands.resolve("notifications.push")?.args?.([])).toEqual(["on", "off"]);
  });

  // spec: UI-1016
  test("a window without push (the desktop window) says so", async () => {
    const { host } = setup(undefined);
    await act(async () => host.commands.resolve("push")?.run(["on"]));
    expect(host.window.get(ERRORS).map((error) => error.text)).toEqual(["This window cannot get push notifications"]);
  });
});
