// Disposable threads (fake hosts): `threads.create { ephemeral: true }` is shown on the summary, deleted with its
// folder once its run settled and nothing waits for it, kept while a dialog waits, and swept at the next start when a
// stop left it behind.

import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { KernelContext } from "../../src/kernel/context.ts";
import { within } from "../kernel/support.ts";
import { cleanup, client, started, workspaceIds } from "./support.ts";

afterEach(cleanup);

/** Resolves once thread `id` is no more in `kernel`'s registry. */
async function gone(kernel: KernelContext, id: string): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const check = () => {
    if (kernel.threads.get(id) === undefined) resolve();
  };
  const stop = kernel.threads.onStopped(check);
  check();
  await within(`thread ${id} to be deleted`, promise).finally(stop);
}

// spec: DMN-1400, PRT-602
test("an ephemeral thread is shown as such and deleted with its folder once its run settled", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  const workspace = { id: workspaceId ?? "" };
  const kept = await user.call("threads.create", { workspace, prompt: "stay" });
  const created = await user.call("threads.create", { workspace, prompt: "go", ephemeral: true });
  expect(created.ephemeral).toBe(true);
  expect("ephemeral" in kept).toBe(false);
  const folder = dirname(kernel.threads.require(created.id).sessionDir);

  await gone(kernel, created.id);
  const listed = (await user.call("threads.list", {})).threads.map((thread) => thread.id);
  expect(listed).toContain(kept.id);
  expect(listed).not.toContain(created.id);
  await within(
    "the thread's folder to go",
    (async () => {
      while (existsSync(folder)) await Bun.sleep(5);
    })(),
  );
});

// spec: DMN-1401
test("an ephemeral thread stays while a dialog waits for the user, and goes once its next run settled", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  const created = await user.call("threads.create", { workspace: { id: workspaceId ?? "" }, ephemeral: true });
  const thread = kernel.threads.require(created.id);
  // Before any run it stays.
  const request = { method: "confirm", id: "d1", title: "Go on?", message: "Proceed" };
  thread.push({ kind: "interaction", request } as never);
  thread.push({ kind: "pi", event: { type: "agent_settled", aborted: false } } as never);
  // The check runs in a later turn of the event loop: wait for one after it.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(kernel.threads.get(created.id)).toBe(thread);

  thread.push({ kind: "interaction_cancelled", id: "d1" } as never);
  thread.push({ kind: "pi", event: { type: "agent_settled", aborted: false } } as never);
  await gone(kernel, created.id);
});

// spec: DMN-1402, DMN-1714
test("a declared workspace sweeps only the disposable threads whose turns were not interrupted", async () => {
  const first = await started();
  const workspaceId = first.kernel.workspaces.list()[0]?.id ?? "";
  const create = () => first.kernel.threads.create({ workspaceId, client: "test", ephemeral: true });
  const idle = create();
  const interrupted = create();
  await interrupted.start();
  interrupted.push({ kind: "pi", event: { type: "agent_start" } });
  await first.test.stop();

  const userInit = join(first.test.dir, "init.ts");
  writeFileSync(userInit, `export default ctx => ctx.workspaces.local(${JSON.stringify(first.test.workspaces[0])})`);
  const second = await started({ userInit, workspaces: [] }, first.test);
  await second.kernel.user.ready();
  await gone(second.kernel, idle.id);
  expect(second.kernel.threads.require(interrupted.id).row.interruptedAt).not.toBeNull();
});

// spec: DMN-1402
test("a daemon start deletes the ephemeral threads a stop left behind", async () => {
  const first = await started();
  const user = client(first.test);
  const [workspaceId] = await workspaceIds(user);
  const created = await user.call("threads.create", { workspace: { id: workspaceId ?? "" }, ephemeral: true });
  const kept = await user.call("threads.create", { workspace: { id: workspaceId ?? "" } });
  await first.test.stop();

  const second = await started({}, first.test);
  await gone(second.kernel, created.id);
  expect(second.kernel.threads.get(kept.id)).toBeDefined();
});

// spec: DMN-1401
test("an ephemeral thread stays while a call of its host is in flight, as a delivery of its children's results", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  const created = await user.call("threads.create", { workspace: { id: workspaceId ?? "" }, ephemeral: true });
  const thread = kernel.threads.require(created.id);
  await thread.start();
  const held = thread.call("test.hold", null);
  thread.push({ kind: "pi", event: { type: "agent_settled", aborted: false } } as never);
  // The check runs in a later turn of the event loop: wait for one after it.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(kernel.threads.get(created.id)).toBe(thread);

  await thread.call("test.release", null);
  await held;
  thread.push({ kind: "pi", event: { type: "agent_settled", aborted: false } } as never);
  await gone(kernel, created.id);
});

// spec: DMN-1401
test("an ephemeral thread whose run settled during a call of its host goes once the call ended, with no new event", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  const created = await user.call("threads.create", { workspace: { id: workspaceId ?? "" }, ephemeral: true });
  const thread = kernel.threads.require(created.id);
  await thread.start();
  const held = thread.call("test.hold", null);
  thread.push({ kind: "pi", event: { type: "agent_settled", aborted: false } } as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(kernel.threads.get(created.id)).toBe(thread);

  // The call ends (a title request outlasting the turn): no thread event follows, yet the thread goes.
  await thread.call("test.release", null);
  await held;
  await gone(kernel, created.id);
});
