// A `task` child the last run left unfinished (its turn interrupted by the daemon's stop), on the next start (fake
// hosts, `threads.autoResume` declared in the user's init file): resumed, it goes on and ends with its answer; not
// resumed, it ends `aborted`, so `task_wait` answers and its parent archives without a running-child conflict.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localRootOf, runningChildren } from "../../src/features/subagents.ts";
import { RESUME_NOTICE, resumedAtStart } from "../../src/features/threads/interrupted.ts";
import type { CallContext } from "../../src/kernel/context.ts";
import { SubagentKernelMethods, type WaitAnswer } from "../../src/pi/features/subagents/contract.ts";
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
async function restartedWithChild(
  enabled: boolean,
  declared = false,
): Promise<{ life: Lifecycle; parentId: string; childId: string }> {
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
  await child.prompt({ text: "hello" });
  await answered(first.k, child, 2);
  // Both mid-turn when the daemon stops: their turns are marked interrupted.
  for (const thread of [parent, child]) thread.push({ kind: "pi", event: { type: "agent_start" } });
  await first.test.daemon.stop();
  if (declared) {
    writeFileSync(
      options.userInit,
      `export default ctx => {
        ctx.settings({ threads: { autoResume: ${enabled} } });
        ctx.workspaces.local(${JSON.stringify(first.test.workspaces[0])});
      }`,
    );
  }
  const life = await lifecycle(
    declared ? { ...options, workspaces: first.test.workspaces.slice(1) } : options,
    first.test,
  );
  await life.k.user.ready();
  return { life, parentId: parent.id, childId: child.id };
}

// spec: DMN-1714, AGT-382, AGT-424
test("a declared workspace restores its task children before resuming them", async () => {
  const { life, parentId, childId } = await restartedWithChild(true, true);
  expect(localRootOf(life.k, childId)).toBe(parentId);
  const waited = await within("task_wait to answer", taskWait(life, parentId, childId));
  expect(waited.results).toEqual([
    expect.objectContaining({ threadId: childId, status: "completed", output: `echo: ${RESUME_NOTICE}` }),
  ]);
});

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
