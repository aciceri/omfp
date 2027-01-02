/**
 * Web Push (DMN-916, DMN-919..DMN-924, PRT-241..PRT-243): the daemon pushes notifications to the devices that
 * subscribed (`push.subscribe`), phones with the installed PWA among them, through their push service; crypto in
 * `push/webpush.ts`. The VAPID key is generated the first time it is needed and kept in the store.
 *
 * Pushes go out while no window reports the focus (`k.windows.connections()`, no window at all included) or for a
 * `high` urgency, never with `ui.notifications` `never`. The thread notices the windows show (UI-096: a thread
 * starts needing the user, fails, or finishes its turn) are found here on every thread event and pushed;
 * `notify.send` and `agents.notify` push through `pushToDevices`.
 */

import type { PushDevice, PushDevices, PushKey, Urgency } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import type { Migrations } from "../kernel/store.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import { RpcFailure } from "../rpc.ts";
import { checkEndpoint, decodeKeys, encrypt, generateVapidKey, topic, VapidKey } from "./push/webpush.ts";

/** What a device shows (DMN-921): text only; pressing it opens `url`, a path of the UI. */
export interface PushMessage {
  title: string;
  body: string;
  tag?: string;
  url?: string;
  threadId?: string;
}

/** How long a push service keeps a message for an unreachable device, in seconds. */
const TTL = "86400";
/** How long the daemon waits for a push service. */
const TIMEOUT_MS = 10_000;
/** The longest device label kept, in characters. */
const MAX_LABEL_CHARS = 200;
/** The title of a thread without one, as the windows show it. */
const UNTITLED = "New thread";

const MIGRATIONS = [
  "CREATE TABLE push_key (id INTEGER PRIMARY KEY CHECK (id = 1), pkcs8 BLOB NOT NULL)",
  "CREATE TABLE push_subscriptions (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, " +
    "label TEXT, created_at INTEGER NOT NULL)",
];

/** What the store runs for it (`Feature.migrations`). */
export const migrations: Migrations = { push: MIGRATIONS };

interface SubscriptionRow {
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string | null;
  created_at: number;
}

/** The pusher of each daemon, for `pushToDevices`. */
const pushers = new WeakMap<KernelContext, Pusher>();

/**
 * Pushes `message` to every subscribed device when the policy allows it (no focused window, or `urgency` `high`; never
 * with `ui.notifications` `never`); resolves with how many push services took it (2xx). For `notify.send` and
 * `agents.notify`.
 */
export function pushToDevices(k: KernelContext, message: PushMessage, urgency: Urgency = "normal"): Promise<number> {
  const pusher = pushers.get(k);
  if (pusher === undefined || !pusher.pushes(urgency)) return Promise.resolve(0);
  return pusher.send(message, urgency);
}

/** The UI path that opens thread `threadId`. */
export function threadUrl(threadId: string): string {
  return `/#thread=${threadId}`;
}

class Pusher {
  #key: Promise<VapidKey> | undefined;

  constructor(private readonly k: KernelContext) {}

  /** The VAPID key, generated and kept the first time (DMN-920). */
  key(): Promise<VapidKey> {
    this.#key ??= this.#loadKey();
    this.#key.catch(() => {
      this.#key = undefined;
    });
    return this.#key;
  }

  async #loadKey(): Promise<VapidKey> {
    const db = this.k.store.db;
    const kept = db.query<{ pkcs8: Uint8Array<ArrayBuffer> }, []>("SELECT pkcs8 FROM push_key WHERE id = 1").get();
    if (kept !== null) return VapidKey.fromPkcs8(new Uint8Array(kept.pkcs8));
    const pkcs8 = await generateVapidKey();
    // Another call may have stored one meanwhile: the first one stays.
    db.query("INSERT INTO push_key (id, pkcs8) VALUES (1, $pkcs8) ON CONFLICT (id) DO NOTHING").run({ pkcs8 });
    const stored = db.query<{ pkcs8: Uint8Array<ArrayBuffer> }, []>("SELECT pkcs8 FROM push_key WHERE id = 1").get();
    return VapidKey.fromPkcs8(new Uint8Array(stored?.pkcs8 ?? pkcs8));
  }

  /** Whether a notification of `urgency` goes to the devices (DMN-916..DMN-919). */
  pushes(urgency: Urgency): boolean {
    if (this.k.index.state.settings.ui.notifications === "never") return false;
    return urgency === "high" || !this.k.windows.connections().some((window) => window.focused);
  }

  devices(): SubscriptionRow[] {
    return this.k.store.db
      .query<SubscriptionRow, []>("SELECT * FROM push_subscriptions ORDER BY created_at DESC, rowid DESC")
      .all();
  }

  /** Pushes `message` to every device at once; resolves with how many push services took it (DMN-923). */
  async send(message: PushMessage, urgency: Urgency): Promise<number> {
    const devices = this.devices();
    if (devices.length === 0) return 0;
    const payload = new TextEncoder().encode(JSON.stringify(message));
    const tagTopic = message.tag === undefined ? undefined : await topic(message.tag);
    const deliveries = await Promise.all(devices.map((device) => this.#deliver(device, payload, urgency, tagTopic)));
    return deliveries.filter((delivered) => delivered).length;
  }

  async #deliver(
    device: SubscriptionRow,
    payload: Uint8Array<ArrayBuffer>,
    urgency: Urgency,
    tagTopic: string | undefined,
  ): Promise<boolean> {
    let request: Request;
    try {
      const endpoint = checkEndpoint(device.endpoint);
      if (typeof endpoint === "string") throw new Error(endpoint);
      const keys = decodeKeys(device.p256dh, device.auth);
      if (typeof keys === "string") throw new Error(keys);
      const body = await encrypt(keys.p256dh, keys.auth, payload);
      const headers: Record<string, string> = {
        Authorization: await (await this.key()).authorization(endpoint, Date.now()),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL,
        Urgency: urgency,
      };
      if (tagTopic !== undefined) headers.Topic = tagTopic;
      request = new Request(endpoint, { method: "POST", headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      this.k.log(`push: cannot prepare a push to ${device.endpoint}: ${errorText(error)}`);
      return false;
    }
    try {
      const response = await fetch(request);
      if (response.ok) return true;
      if (response.status === 404 || response.status === 410) {
        this.k.store.db.query("DELETE FROM push_subscriptions WHERE endpoint = $endpoint").run({
          endpoint: device.endpoint,
        });
        this.k.log(`push: subscription gone, dropped: ${device.endpoint}`);
        return false;
      }
      this.k.log(`push: ${device.endpoint} refused a push: ${response.status} ${await response.text()}`);
    } catch (error) {
      this.k.log(`push: cannot reach ${device.endpoint}: ${errorText(error)}`);
    }
    return false;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What a thread notice compares (UI-096). */
interface Shown {
  attention: boolean;
  failed: boolean;
  settled: boolean;
  running: boolean;
}

function shown(thread: ThreadRuntime): Shown {
  const { process, settled } = thread.state;
  return {
    // A pending dialog or an `omfp_card` call waiting for its answer, as the windows see it.
    attention: thread.needsAttention,
    failed: process.state === "failed",
    settled,
    running: process.state === "running",
  };
}

/** The notice a change of what a thread shows deserves: it starts needing the user, fails, or finishes its turn. */
function notice(before: Shown, after: Shown): string | undefined {
  if (after.attention && !before.attention) return "needs you";
  if (after.failed && !before.failed) return "failed";
  if (after.settled && !before.settled && after.running && !after.attention) return "finished its turn";
  return undefined;
}

export function install(k: KernelContext): void {
  k.store.migrate("push", MIGRATIONS);
  const pusher = new Pusher(k);
  pushers.set(k, pusher);

  k.methods.define("push.key", async (): Promise<PushKey> => ({ publicKey: (await pusher.key()).publicKey }));

  k.methods.define("push.subscribe", (raw) => {
    const params = new Params("push.subscribe", raw);
    const endpoint = params.string("endpoint");
    const keys = params.optionalObject("keys");
    if (keys === undefined) throw params.invalid("`keys` must be an object");
    const p256dh = keys.string("p256dh");
    const auth = keys.string("auth");
    const url = checkEndpoint(endpoint);
    if (typeof url === "string") throw new RpcFailure("bad_request", url);
    const decoded = decodeKeys(p256dh, auth);
    if (typeof decoded === "string") throw new RpcFailure("bad_request", decoded);
    const label = [...(params.optionalString("label")?.trim() ?? "")].slice(0, MAX_LABEL_CHARS).join("");
    k.store.db
      .query(
        "INSERT INTO push_subscriptions (endpoint, p256dh, auth, label, created_at) " +
          "VALUES ($endpoint, $p256dh, $auth, $label, $createdAt) ON CONFLICT (endpoint) DO UPDATE SET " +
          "p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label",
      )
      .run({ endpoint, p256dh, auth, label: label === "" ? null : label, createdAt: Date.now() });
    return {};
  });

  k.methods.define("push.unsubscribe", (raw) => {
    const endpoint = new Params("push.unsubscribe", raw).string("endpoint");
    k.store.db.query("DELETE FROM push_subscriptions WHERE endpoint = $endpoint").run({ endpoint });
    return {};
  });

  k.methods.define(
    "push.devices",
    (): PushDevices => ({
      devices: pusher
        .devices()
        .map((row): PushDevice => ({ endpoint: row.endpoint, label: row.label, createdAt: row.created_at })),
    }),
  );

  // Thread notices (DMN-916): a thread's first state seen is its baseline.
  const seen = new Map<string, Shown>();
  for (const thread of k.threads.list()) seen.set(thread.id, shown(thread));
  k.threads.onEvent((thread) => {
    const after = shown(thread);
    const before = seen.get(thread.id);
    seen.set(thread.id, after);
    if (before === undefined || thread.row.archivedAt !== null) return;
    const body = notice(before, after);
    if (body === undefined || !pusher.pushes("normal")) return;
    const title = thread.row.title.trim() === "" ? UNTITLED : thread.row.title;
    void pusher.send({ title, body, tag: thread.id, url: threadUrl(thread.id), threadId: thread.id }, "normal");
  });
}
