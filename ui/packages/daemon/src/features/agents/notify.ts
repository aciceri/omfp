/**
 * Notifications and opened files (DMN-060, DMN-125..DMN-127, DMN-917, DMN-918, PRT-240): `notify.send`, the one way
 * windows, widgets and init files notify the user, and the agents' `agents.notify` and `agents.open_file` (PRT-452),
 * about their own thread. A window is "the user's" when it has the focus, else when it was used last
 * (`lastActiveAt`), among the connections that reported their state (`k.windows.connections()`, DMN-1360: never a
 * script's `omfp call`); devices get a push while no window has the focus, or always with `urgency: "high"`.
 */

import { type AgentOpenedFile, type NotifySent, threadTopic, type Urgency } from "@omfp/protocol";
import type { KernelContext, WindowInfo } from "../../kernel/context.ts";
import { Params } from "../../kernel/errors.ts";
import { RpcFailure } from "../../rpc.ts";
import { pushToDevices, threadUrl } from "../push.ts";

/** Longest title of a notification, in characters (DMN-127, DMN-918). */
export const MAX_NOTIFY_TITLE_CHARS = 100;
/** Longest body of a notification, in characters (DMN-127, DMN-918). */
export const MAX_NOTIFY_BODY_CHARS = 500;
/** Longest `tag` of `notify.send`, in characters (DMN-918). */
const MAX_TAG_CHARS = 64;

/**
 * The window the user is on, among those `accept`s: the focused one, else the one used last; `undefined` without
 * one.
 */
export function userWindow(
  k: KernelContext,
  accept: (window: WindowInfo) => boolean = () => true,
): WindowInfo | undefined {
  const windows = k.windows.connections().filter(accept);
  const ranked = windows.sort((a, b) => Number(b.focused) - Number(a.focused) || b.lastActiveAt - a.lastActiveAt);
  return ranked[0];
}

/** The user's window among those following thread `threadId`'s topic (windows act on its events only then). */
function followingWindow(k: KernelContext, threadId: string): WindowInfo | undefined {
  const topic = threadTopic(threadId);
  return userWindow(k, (window) => k.windows.follows(window.connection, topic));
}

/** `value` trimmed: not blank, at most `max` characters; `bad_request` otherwise. */
export function bounded(value: string, key: string, max: number): string {
  const text = value.trim();
  if (text === "") throw new RpcFailure("bad_request", `\`${key}\` must not be blank`);
  if ([...text].length > max) throw new RpcFailure("bad_request", `\`${key}\` must be at most ${max} characters`);
  return text;
}

function urgencyOf(params: Params): Urgency {
  const urgency = params.optionalString("urgency") ?? "normal";
  if (urgency !== "normal" && urgency !== "high") throw params.invalid('`urgency` must be "normal" or "high"');
  return urgency;
}

/** `notify.send` (PRT-240, DMN-918). */
export async function notifySend(k: KernelContext, raw: unknown): Promise<NotifySent> {
  const params = new Params("notify.send", raw);
  const title = bounded(params.string("title"), "title", MAX_NOTIFY_TITLE_CHARS);
  const body = bounded(params.string("body"), "body", MAX_NOTIFY_BODY_CHARS);
  const url = params.optionalString("url");
  if (url !== undefined && !/^\/(?![/\\])/.test(url)) {
    throw params.invalid(
      `\`url\` must be a path of the omfp UI starting with one \`/\` (e.g. /app/Home), not \`${url}\``,
    );
  }
  const given = params.optionalString("tag");
  const threadId = params.optionalString("threadId")?.trim() || undefined;
  const tag = given === undefined ? threadId : bounded(given, "tag", MAX_TAG_CHARS);
  const urgency = urgencyOf(params);
  const target = userWindow(k);
  const window =
    target !== undefined &&
    k.windows.notify(target.connection, {
      kind: "notify",
      title,
      body,
      ...(threadId === undefined ? {} : { threadId }),
      ...(url === undefined ? {} : { url }),
      ...(tag === undefined ? {} : { tag }),
    });
  // `pushToDevices` pushes only while no window has the focus, or for a high urgency.
  const devices = await pushToDevices(
    k,
    {
      title,
      body,
      ...(tag === undefined ? {} : { tag }),
      ...(url !== undefined ? { url } : threadId !== undefined ? { url: threadUrl(threadId) } : {}),
      ...(threadId === undefined ? {} : { threadId }),
    },
    urgency,
  );
  if (!window && devices === 0) {
    throw new RpcFailure(
      "not_found",
      "nobody was notified: no omfp window is open and no device got the push (push.devices lists the subscribed ones)",
    );
  }
  return { window, devices };
}

/**
 * `agents.notify` (DMN-1022): a `notify` event naming the user's window among those following
 * the thread; without one, a `notify` window request to the user's window, whatever it shows; and a push.
 */
export async function agentNotify(k: KernelContext, threadId: string, raw: unknown): Promise<NotifySent> {
  const params = new Params("agents.notify", raw);
  const title = bounded(params.string("title"), "title", MAX_NOTIFY_TITLE_CHARS);
  const body = bounded(params.string("body"), "body", MAX_NOTIFY_BODY_CHARS);
  const urgency = urgencyOf(params);
  const thread = k.threads.require(threadId);
  const follower = followingWindow(k, threadId);
  let window = false;
  if (follower !== undefined) {
    thread.push({ kind: "notify", id: crypto.randomUUID(), connection: follower.connection, title, body });
    window = true;
  } else {
    const other = userWindow(k);
    window = other !== undefined && k.windows.notify(other.connection, { kind: "notify", threadId, title, body });
  }
  const devices = await pushToDevices(k, { title, body, tag: threadId, url: threadUrl(threadId), threadId }, urgency);
  if (!window && devices === 0) {
    throw new RpcFailure(
      "not_found",
      "nobody was notified: no omfp window is open and no device got the push; tell the user in your reply instead",
    );
  }
  return { window, devices };
}

/** `agents.open_file` (DMN-1023): an `open_file` event naming the user's window. */
export function agentOpenFile(k: KernelContext, threadId: string, raw: unknown): AgentOpenedFile {
  const params = new Params("agents.open_file", raw);
  const path = params.string("path").trim();
  if (path === "") throw params.invalid("`path` must be a non-empty string");
  const line = params.raw("line");
  if (line !== undefined && line !== null && !(Number.isInteger(line) && (line as number) >= 1)) {
    throw params.invalid("`line` must be a positive integer");
  }
  const thread = k.threads.require(threadId);
  // Only a window following the thread acts on its `open_file` events.
  const target = followingWindow(k, threadId);
  if (target === undefined) throw new RpcFailure("not_found", "no omfp window shows this thread to open the file in");
  thread.push({
    kind: "open_file",
    id: crypto.randomUUID(),
    connection: target.connection,
    path,
    line: typeof line === "number" ? line : null,
  });
  return { connection: target.connection };
}
