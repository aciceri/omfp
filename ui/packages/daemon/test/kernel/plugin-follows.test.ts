// A plugin's follow of a thread (DMN-1226) cancelled while the thread is still hydrating: an unfollow or the host's exit
// meanwhile leaves no listener and no follow count behind. A fake kernel context holds the registered handlers and a
// thread whose hydration the test finishes.

import { expect, test } from "bun:test";
import type { ThreadEvent } from "@omfp/core";
import { KernelMethodsForHosts } from "../../src/contracts.ts";
import { install, isFollowed } from "../../src/features/plugin-hosts.ts";
import type { HostHandler, KernelContext } from "../../src/kernel/context.ts";

import { ThreadImages } from "../../src/kernel/thread-images.ts";

interface Fake {
  push(event: ThreadEvent): void;
  notices: unknown[];
  k: KernelContext;
  handlers: Map<string, HostHandler>;
  /** Thread event listeners installed now. */
  listeners: Set<unknown>;
  /** Finishes the thread's pending hydration. */
  hydrated(): void;
  /** The user host exits. */
  exit(): void;
}

function fake(): Fake {
  const handlers = new Map<string, HostHandler>();
  const listeners = new Set<(event: ThreadEvent) => void>();
  const notices: unknown[] = [];
  const images = new ThreadImages("/images/key/t1");
  const exited: (() => void)[] = [];
  let hydration = Promise.withResolvers<void>();
  const thread = {
    id: "t1",
    workspace: { id: "w1" },
    state: {} as unknown,
    inlineImage: images.inline.bind(images),
    summary: () => ({ id: "t1" }),
    hydrate: () => hydration.promise,
  };
  const k = {
    paths: { dataDir: "/nonexistent" },
    methods: { define() {} },
    hosts: { handle: (method: string, handler: HostHandler) => handlers.set(method, handler) },
    threads: {
      require: () => thread,
      onThreadEvent: (_id: string, listener: (event: ThreadEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onStopped() {},
    },
    user: {
      notify(_method: string, notice: unknown) {
        notices.push(notice);
      },
      onExited: (listener: () => void) => exited.push(listener),
    },
    workspaces: { onHostExited() {}, onRemoved() {}, list: () => [] },
    windows: { onClosed() {} },
  } as unknown as KernelContext;
  install(k);
  return {
    k,
    push(event) {
      thread.state = images.externalize(event);
      for (const listener of listeners) listener(event);
    },
    notices,
    handlers,
    listeners,
    hydrated: () => {
      hydration.resolve();
      hydration = Promise.withResolvers<void>();
    },
    exit: () => {
      for (const listener of exited) listener();
    },
  };
}

const call = (f: Fake, method: string, params: unknown) =>
  Promise.resolve(f.handlers.get(method)?.({ kind: "user" }, params));

// spec: DMN-1226
test("an unfollow while the thread hydrates cancels the follow: no listener, no count", async () => {
  const f = fake();
  const following = call(f, KernelMethodsForHosts.follow, { followId: "f1", threadId: "t1" });
  await call(f, KernelMethodsForHosts.unfollow, { followId: "f1" });
  f.hydrated();
  await expect(following).rejects.toThrow("cancelled");
  expect(f.listeners.size).toBe(0);
  expect(isFollowed(f.k, "t1")).toBe(false);

  // A later follow of the same id still works, and its unfollow ends it.
  const again = call(f, KernelMethodsForHosts.follow, { followId: "f1", threadId: "t1" });
  f.hydrated();
  await again;
  expect(isFollowed(f.k, "t1")).toBe(true);
  await call(f, KernelMethodsForHosts.unfollow, { followId: "f1" });
  expect(f.listeners.size).toBe(0);
  expect(isFollowed(f.k, "t1")).toBe(false);
});

// spec: DMN-1226
test("the host exiting while the thread hydrates cancels the follow", async () => {
  const f = fake();
  const following = call(f, KernelMethodsForHosts.follow, { followId: "f1", threadId: "t1" });
  f.exit();
  f.hydrated();
  await expect(following).rejects.toThrow("cancelled");
  expect(f.listeners.size).toBe(0);
  expect(isFollowed(f.k, "t1")).toBe(false);
});

// spec: DMN-1697
test("a plugin gets inline images both in live events and in an initial snapshot", async () => {
  const f = fake();
  const follow = async (id: string) => {
    const pending = call(f, KernelMethodsForHosts.follow, { followId: id, threadId: "t1" });
    f.hydrated();
    return pending;
  };
  await follow("before");
  const event: ThreadEvent = {
    kind: "pi",
    event: {
      type: "message_end",
      message: {
        role: "user",
        content: [{ type: "image", mimeType: "image/png", data: "YWJj" }],
      },
    },
  };
  f.push(event);
  expect(f.notices).toEqual([{ followId: "before", event }]);
  expect(await follow("after")).toMatchObject({ state: event });
});
