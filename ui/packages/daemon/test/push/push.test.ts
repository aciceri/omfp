// Web Push against a real daemon (fake hosts, port 0, a temporary directory) and a fake push service on loopback:
// the VAPID key, subscriptions, the pushes of thread notices while no window has the focus, the policy and gone
// devices.

import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PushDevices, PushKey } from "@omfp/protocol";
import { base64url } from "../../src/features/push/webpush.ts";
import { pushToDevices } from "../../src/features/push.ts";
import type { Feature, KernelContext } from "../../src/index.ts";
import { Params } from "../../src/kernel/errors.ts";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon, within } from "../kernel/support.ts";
import { type Device, decrypt, device } from "./device.ts";

/** What the fake push service received. */
interface Received {
  path: string;
  headers: Headers;
  body: Uint8Array<ArrayBuffer>;
}

const received: Received[] = [];
const arrivals = new Set<() => void>();
const service = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    received.push({ path, headers: request.headers, body: new Uint8Array(await request.arrayBuffer()) });
    for (const wake of arrivals) wake();
    return new Response(null, { status: path === "/gone" ? 410 : 201 });
  },
});

/** Waits until the service received `count` pushes in all. */
async function pushes(count: number): Promise<Received[]> {
  const arrived = async () => {
    while (received.length < count) {
      const { promise, resolve } = Promise.withResolvers<void>();
      arrivals.add(resolve);
      await promise;
      arrivals.delete(resolve);
    }
  };
  await within(`${count} pushes`, arrived(), () => JSON.stringify(received.map(({ path }) => path)));
  return received;
}

/** Test methods: set the caller's focus, push through `pushToDevices`, set `[ui] notifications`, a waiting card. */
const probe: Feature = {
  install(k: KernelContext) {
    k.methods.define("test.focus", (params, call) => {
      k.windows.setFocus(call.connection ?? -1, new Params("test.focus", params).optionalBoolean("focused") === true);
      return {};
    });
    k.methods.define("test.push", async (params) => ({
      devices: await pushToDevices(
        k,
        { title: "Hi", body: "there", tag: "probe" },
        new Params("test.push", params).string("urgency") === "high" ? "high" : "normal",
      ),
    }));
    k.methods.define("test.never", () => {
      const settings = k.index.state.settings;
      k.index.setSettings({ ...settings, ui: { ...settings.ui, notifications: "never" } });
      return {};
    });
    // What a thread's host sends while an `omfp_card` call waits for its answer.
    k.methods.define("test.card", (params) => {
      const thread = k.threads.require(new Params("test.card", params).string("threadId"));
      thread.push({
        kind: "pi",
        event: {
          type: "tool_execution_update",
          toolCallId: "card-1",
          toolName: "omfp_card",
          partialResult: { content: [], details: { status: "waiting" } },
        },
      });
      return {};
    });
  },
};

let daemon: TestDaemon;
let socket: RawSocket;
let phone: Device;

beforeAll(async () => {
  daemon = await testDaemon({ features: [probe] });
  socket = await RawSocket.ready(daemon.daemon);
  phone = await device();
});

afterAll(async () => {
  socket.close();
  await daemon.stop();
  removeDir(daemon);
  service.stop(true);
});

async function call<T>(method: string, params: unknown): Promise<T> {
  return resultOf(await socket.request(method, params)) as T;
}

async function failure(method: string, params: unknown): Promise<string> {
  const response = await socket.request(method, params);
  if (response.ok) throw new Error(`${method} succeeded`);
  return response.error.code;
}

function subscription(device: Device, path: string, label?: string) {
  return {
    endpoint: `${service.url.origin}${path}`,
    keys: { p256dh: base64url(device.p256dh), auth: base64url(device.auth) },
    ...(label === undefined ? {} : { label }),
  };
}

// spec: PRT-241, DMN-920
test("the VAPID key is one P-256 point, the same across restarts", async () => {
  const { publicKey } = await call<PushKey>("push.key", {});
  expect(publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
  expect(Buffer.from(publicKey, "base64url")[0]).toBe(4);
  expect((await call<PushKey>("push.key", {})).publicKey).toBe(publicKey);

  socket.close();
  await daemon.stop();
  daemon = await testDaemon({ features: [probe] }, daemon);
  socket = await RawSocket.ready(daemon.daemon);
  expect((await call<PushKey>("push.key", {})).publicKey).toBe(publicKey);
});

// spec: PRT-242, PRT-243, DMN-924
test("devices subscribe, are listed newest first, replace their keys and unsubscribe", async () => {
  const other = await device();
  expect(await call("push.subscribe", subscription(other, "/old", "  Old phone  "))).toEqual({});
  await call("push.subscribe", subscription(phone, "/phone", "Phone"));
  await call("push.subscribe", subscription(phone, "/old", "Old phone again"));

  const { devices } = await call<PushDevices>("push.devices", {});
  expect(devices.map(({ endpoint, label }) => [new URL(endpoint).pathname, label])).toEqual([
    ["/phone", "Phone"],
    ["/old", "Old phone again"],
  ]);

  expect(await call("push.unsubscribe", { endpoint: `${service.url.origin}/old` })).toEqual({});
  expect(await call("push.unsubscribe", { endpoint: "https://unknown.example/1" })).toEqual({});
  expect((await call<PushDevices>("push.devices", {})).devices).toHaveLength(1);

  const bad = subscription(phone, "/bad");
  expect(await failure("push.subscribe", { ...bad, endpoint: "http://push.example.net/1" })).toBe("bad_request");
  expect(await failure("push.subscribe", { ...bad, keys: { ...bad.keys, p256dh: "AAAA" } })).toBe("bad_request");
  expect(await failure("push.subscribe", { ...bad, keys: { ...bad.keys, auth: "AAAA" } })).toBe("bad_request");
});

// spec: DMN-916, DMN-921, DMN-922
test("a thread finishing its turn is pushed while no window has the focus", async () => {
  const before = received.length;
  const listed = resultOf(await socket.request("workspaces.list", {})) as { workspaces: { id: string }[] };
  const thread = await call<{ id: string }>("threads.create", { workspace: { id: listed.workspaces[0]?.id } });
  await call("thread.prompt", { threadId: thread.id, text: "hello" });

  const [push] = (await pushes(before + 1)).slice(before);
  expect(push?.path).toBe("/phone");
  const headers = push?.headers ?? new Headers();
  expect(headers.get("content-encoding")).toBe("aes128gcm");
  expect(headers.get("ttl")).toBe("86400");
  expect(headers.get("urgency")).toBe("normal");
  expect(headers.get("topic")).toMatch(/^[A-Za-z0-9_-]{32}$/);
  const { publicKey } = await call<PushKey>("push.key", {});
  expect(headers.get("authorization")).toEndWith(`, k=${publicKey}`);
  const message = JSON.parse((await decrypt(phone.keys, phone.auth, push?.body ?? new Uint8Array())) ?? "null");
  expect(message).toEqual({
    title: "hello",
    body: "finished its turn",
    tag: thread.id,
    url: `/#thread=${thread.id}`,
    threadId: thread.id,
  });
});

// spec: DMN-916
test("a card waiting for the user is pushed as needing them", async () => {
  const listed = resultOf(await socket.request("workspaces.list", {})) as { workspaces: { id: string }[] };
  const thread = await call<{ id: string }>("threads.create", { workspace: { id: listed.workspaces[0]?.id } });
  let before = received.length;
  await call("thread.prompt", { threadId: thread.id, text: "ask me" });
  await pushes(before + 1);

  before = received.length;
  await call("test.card", { threadId: thread.id });

  const [push] = (await pushes(before + 1)).slice(before);
  const message = JSON.parse((await decrypt(phone.keys, phone.auth, push?.body ?? new Uint8Array())) ?? "null");
  expect(message).toMatchObject({ body: "needs you", threadId: thread.id });
});

// spec: DMN-916, DMN-919
test("a focused window holds normal pushes back, high ones go, and `never` pushes nothing", async () => {
  await call("test.focus", { focused: true });
  expect(await call("test.push", { urgency: "normal" })).toEqual({ devices: 0 });
  const before = received.length;
  expect(await call("test.push", { urgency: "high" })).toEqual({ devices: 1 });
  expect(received.slice(before).map(({ headers }) => headers.get("urgency"))).toEqual(["high"]);

  await call("test.focus", { focused: false });
  expect(await call("test.push", { urgency: "normal" })).toEqual({ devices: 1 });

  await call("test.never", {});
  expect(await call("test.push", { urgency: "high" })).toEqual({ devices: 0 });
});

// spec: DMN-923
test("a device whose push service answers 410 is dropped", async () => {
  const daemonWithGone = await testDaemon({ features: [probe] });
  const gone = await RawSocket.ready(daemonWithGone.daemon);
  try {
    resultOf(await gone.request("push.subscribe", subscription(phone, "/gone")));
    expect(resultOf(await gone.request("test.push", { urgency: "high" }))).toEqual({ devices: 0 });
    expect(resultOf(await gone.request("push.devices", {}))).toEqual({ devices: [] });
  } finally {
    gone.close();
    await daemonWithGone.stop();
    removeDir(daemonWithGone);
  }
});
