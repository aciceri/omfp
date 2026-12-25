// A `task` child the last run left unfinished (its turn interrupted by the daemon's stop), on the next start (fake
// hosts, `threads.autoResume` declared in the user's init file): resumed, it goes on and ends with its answer; not
// resumed, it ends `aborted`, so `task_wait` answers and its parent archives without a running-child conflict.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SubagentKernelMethods, type WaitAnswer } from "../../src/agent/subagents.ts";
import { childRole, runningChildren } from "../../src/features/subagents.ts";
import { RESUME_NOTICE, resumedAtStart } from "../../src/features/threads/interrupted.ts";
import type { CallContext } from "../../src/kernel/context.ts";
import { resultOf, within } from "../kernel/support.ts";
import { answered, created, type Lifecycle, lifecycle } from "../lifecycle/support.ts";
import { cleanup } from "../threads/support.ts";

const folders: string[] = [];

afterEach(async () => {
  await cleanup();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Options of a daemon whose user init file sets `threads.autoResume`. */
function autoResume(enabled: boolean): { configDir: string; userInit: string } {
  const configDir = mkdtempSync(join(tmpdir(), "omfp-config-"));
  folders.push(configDir);
  const userInit = join(configDir, "init.ts");
  writeFileSync(userInit, `export default (ctx) => { ctx.settings({ threads: { autoResume: ${enabled} } }); };`);
  return { configDir, userInit };
}

/**
 * A daemon whose parent thread has a `task` child mid-turn when the daemon stops (stored as the `task` call stores it),
 * then the daemon started again on the same data; the parent's and the child's ids.
 */
async function restartedWithChild(enabled: boolean): Promise<{ life: Lifecycle; parentId: string; childId: string }> {
  const options = autoResume(enabled);
  const first = await lifecycle(options);
  const parent = await created(first, "hello");
  await answered(first.k, parent, 2);
  const child = first.k.threads.create({
    workspaceId: first.workspaceId,
    client: `thread/${parent.id}`,
    parent: { threadId: parent.id, readOnly: true },
  });
  first.k.store.db
    .query(
      `INSERT INTO subagents (thread_id, parent_id, tool_call_id, key, agent, task, started_at)
       VALUES (?, ?, 'call_1', 'alpha', ?, 'look around', ?)`,
    )
    .run(child.id, parent.id, JSON.stringify({ name: "task", prompt: "", tools: null }), Date.now());
  await child.conversation.say({ text: "hello", when: "alone" });
  await answered(first.k, child, 2);
  // Both mid-turn when the daemon stops: their turns are marked interrupted.
  for (const thread of [parent, child]) thread.push({ kind: "pi", event: { type: "agent_start" } });
  await first.test.daemon.stop();
  const life = await lifecycle(options, first.test);
  return { life, parentId: parent.id, childId: child.id };
}

/** `task_wait` for `childId`, as the parent's agent calls it. */
function taskWait(life: Lifecycle, parentId: string, childId: string): Promise<WaitAnswer> {
  const agent: CallContext = {
    client: `thread/${parentId}`,
    connection: null,
    principal: { kind: "agent", threadId: parentId },
  };
  return life.k.methods.call(SubagentKernelMethods.wait, { ids: [childId] }, agent) as Promise<WaitAnswer>;
}

// spec: AGT-382
// spec: AGT-383
// spec: AGT-424
// spec: DMN-1228
test("an unfinished child nothing resumes ends aborted: task_wait answers and its parent archives", async () => {
  const { life, parentId, childId } = await restartedWithChild(false);
  // Once interrupted turns were resumed (none here) the child is ended, after one more turn its result is on its way.
  await resumedAtStart(life.k);
  await Promise.resolve();
  expect(runningChildren(life.k, parentId)).toEqual([]);
  // Its interrupted parent is left as the user left it: no message resumed it.
  const parent = life.k.threads.require(parentId);
  expect([parent.hostState, parent.row.interruptedAt === null]).toEqual(["stopped", false]);
  const waited = await within("task_wait to answer", taskWait(life, parentId, childId));
  expect(waited.results).toEqual([
    expect.objectContaining({
      threadId: childId,
      status: "aborted",
      error: "interrupted by a daemon restart and not resumed",
    }),
  ]);
  expect(waited.text).not.toContain("already delivered");
  resultOf(await life.raw.request("threads.archive", { threadId: parentId }));
});

// spec: AGT-382
// spec: AGT-383
// spec: DMN-1228
test("an unfinished child resumed at start goes on and ends with its answer", async () => {
  const { life, parentId, childId } = await restartedWithChild(true);
  const waited = await within("task_wait to answer", taskWait(life, parentId, childId));
  expect(waited.results).toEqual([
    expect.objectContaining({ threadId: childId, status: "completed", output: `echo: ${RESUME_NOTICE}` }),
  ]);
});

// spec: AGT-544
test("the kernel parses a whole child batch before creation and owns the accepted role", async () => {
  const life = await lifecycle({});
  const { k } = life;
  const parent = await created(life, "hello");
  await answered(k, parent, 2);
  const call: CallContext = {
    client: `thread/${parent.id}`,
    connection: null,
    principal: { kind: "agent", threadId: parent.id },
  };
  const tools: string[] = [];
  const agent = { name: "task", prompt: "", tools };
  const item = { key: "alpha", task: "look around", readOnly: true, agent };
  const start = (tasks: readonly unknown[]) =>
    k.methods.call(SubagentKernelMethods.start, { toolCallId: "turn", tasks }, call);
  const original = k.threads.list().map((t) => t.id);
  for (const bad of [
    { agent: { ...agent, tools: [false] } },
    { effort: "ultra" },
    { task: " " },
    { readOnly: "false" },
    { budget: 0 },
    { model: { provider: "p" } },
    { extra: true },
    { key: "ALPHA" },
  ]) {
    await expect(start([item, { ...item, key: "beta", ...bad }])).rejects.toMatchObject({ code: "bad_request" });
    expect(k.threads.list().map((t) => t.id)).toEqual(original);
  }
  await expect(k.methods.call(SubagentKernelMethods.wait, { ids: null }, call)).rejects.toMatchObject({
    code: "bad_request",
  });
  const pending = start([item]);
  tools.push("shell");
  agent.prompt = "replacement";
  await pending;
  const child = k.threads.list().find((t) => t.row.parentThreadId === parent.id);
  if (!child) throw new Error("Missing child");
  const role = childRole(k, child);
  expect(role?.agent).toEqual({ name: "task", prompt: "", tools: [] });
  expect(Object.isFrozen(role?.agent)).toBe(true);
  expect(Object.isFrozen(role?.agent.tools)).toBe(true);
});

// spec: AGT-544
test("native and managed callers cannot bypass the scheduler to create a Pi child", async () => {
  const { k, workspaceId } = await lifecycle({});
  const client = "test";
  const native = k.threads.create({
    workspaceId,
    client,
    harness: {
      version: 1,
      revision: "e".repeat(64),
      identity: {
        kind: "claude",
        node: "local",
        id: "a",
        account: "office",
        access: "full",
        tools: "omfp",
        checksLogin: true,
      },
    },
  });
  const managed = k.threads.create({ workspaceId, client, reservation: { runId: "swarm", threadId: "A".repeat(26) } });
  const before = k.threads.list().map((t) => t.id);
  for (const parent of [native, managed]) {
    const call: CallContext = {
      client: `thread/${parent.id}`,
      connection: null,
      principal: { kind: "agent", threadId: parent.id },
    };
    const tasks = [{ key: "alpha", task: "answer", readOnly: true, agent: { name: "task", tools: [], prompt: "" } }];
    await expect(
      k.methods.call(SubagentKernelMethods.start, { toolCallId: "turn", tasks }, call),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(k.threads.list().map((t) => t.id)).toEqual(before);
  }
});
