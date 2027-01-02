// Where `agents.notify` and `agents.open_file` reach the user (DMN-1022, DMN-1023): a window following the calling
// thread gets the thread's event; without one, the user's window gets a `notify` window request. A fake kernel
// context records what each path does.

import { expect, test } from "bun:test";
import type { ThreadEvent } from "@omfp/core";
import type { WindowRequest } from "@omfp/protocol";
import { agentNotify, agentOpenFile } from "../../src/features/agents/notify.ts";
import type { KernelContext, WindowInfo } from "../../src/kernel/context.ts";

interface Fake {
  k: KernelContext;
  events: ThreadEvent[];
  requests: { connection: number; request: WindowRequest }[];
}

/** Windows 1 (focused, following nothing) and 2 (used earlier); `following` lists the windows following thread `t1`. */
function fake(following: number[]): Fake {
  const events: ThreadEvent[] = [];
  const requests: Fake["requests"] = [];
  const windows: WindowInfo[] = [
    { connection: 1, client: "phone", secretInput: true, connectedAt: 0, lastActiveAt: 20, focused: true },
    { connection: 2, client: "laptop", secretInput: true, connectedAt: 0, lastActiveAt: 10, focused: false },
  ];
  const k = {
    windows: {
      connections: () => windows,
      follows: (connection: number, topic: string) => topic === "thread/t1" && following.includes(connection),
      notify: (connection: number, request: WindowRequest) => {
        requests.push({ connection, request });
        return true;
      },
    },
    threads: { require: () => ({ push: (event: ThreadEvent) => events.push(event) }) },
  } as unknown as KernelContext;
  return { k, events, requests };
}

// spec: DMN-1022
test("agents.notify names a window following the thread, else sends the user's window a notify request", async () => {
  const followed = fake([2]);
  expect(await agentNotify(followed.k, "t1", { title: "Tests", body: "Done" })).toEqual({ window: true, devices: 0 });
  expect(followed.events).toMatchObject([{ kind: "notify", connection: 2, title: "Tests", body: "Done" }]);
  expect(followed.requests).toEqual([]);

  const unfollowed = fake([]);
  expect(await agentNotify(unfollowed.k, "t1", { title: "Tests", body: "Done" })).toEqual({ window: true, devices: 0 });
  expect(unfollowed.events).toEqual([]);
  expect(unfollowed.requests).toEqual([
    { connection: 1, request: { kind: "notify", threadId: "t1", title: "Tests", body: "Done" } },
  ]);
});

// spec: DMN-1023
test("agents.open_file names a window following the thread and fails without one", () => {
  const followed = fake([2]);
  expect(agentOpenFile(followed.k, "t1", { path: "src/a.ts", line: 3 })).toEqual({ connection: 2 });
  expect(followed.events).toMatchObject([{ kind: "open_file", connection: 2, path: "src/a.ts", line: 3 }]);
  expect(() => agentOpenFile(fake([]).k, "t1", { path: "src/a.ts" })).toThrow("no omfp window shows this thread");
});
