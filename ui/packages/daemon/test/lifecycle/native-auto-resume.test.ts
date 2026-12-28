// Native threads interrupted by a daemon stop automatically resume on restart when `threads.autoResume` is enabled
// (including with `--no-pi`), while unresolved pending journals, swarms, archived threads and disabled autoResume
// stay untouched (DMN-2043, DMN-1228, DMN-1734, DMN-1764).

import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { INDEX_TOPIC, SwarmPlan, threadTopic } from "@omfp/protocol";
import { RESUME_NOTICE, resumedAtStart } from "../../src/features/threads/interrupted.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import { configured, waitFor } from "../kernel/profiles.ts";
import { client, removeDir, until } from "../kernel/support.ts";

function writeAutoResume(dir: string, enabled: boolean): string {
  const userInit = join(dir, "init.ts");
  writeFileSync(userInit, `export default (ctx) => { ctx.settings({ threads: { autoResume: ${enabled} } }); };`);
  return userInit;
}

// spec: DMN-2043, DMN-1228, DMN-1735, DMN-2119
test.each([
  ["claude", "wait", "resumed"],
  ["codex", "hang", `reply ${RESUME_NOTICE}`],
  ["codex", "open tools", `reply ${RESUME_NOTICE}`],
  ["antigravity", "wait", "resume reply"],
] as const)(
  "%s mid-turn (%s) is marked on daemon stop, stays stopped when autoResume is off, and resumes its session when on",
  async (kind, holdPrompt, expectedReply) => {
    const f = configured();
    f.write([f[kind]]);
    const userInit = writeAutoResume(f.paths.dir, false);
    let t = await f.launch(false, { userInit });
    let c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
      if (!profile) throw new Error(`Missing ${kind} profile`);
      const { id: threadId } = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        prompt: holdPrompt,
      });
      c.subscribe(threadTopic(threadId));
      await until(c, `${kind} turn running`, (m) => m.thread(threadId)?.state.settled === false);
      if (holdPrompt === "open tools")
        await until(c, "all tools open before shutdown", (m) => m.thread(threadId)?.state.tools.length === 256);
      const originalSessionId = c.model.thread(threadId)?.state.session?.session_id;
      const openIds = c.model.thread(threadId)?.state.tools.map((tool) => tool.tool_call_id);
      expect(originalSessionId).toBeTruthy();

      // Graceful daemon stop interrupts the running turn and drains cleanly (pending=0 in native.sqlite).
      c.close();
      await t.stop();

      // With autoResume off, the thread stays marked interrupted and its host stays stopped.
      const offKernel = Promise.withResolvers<KernelContext>();
      t = await f.launch(false, {
        userInit,
        features: [{ install: (k) => offKernel.resolve(k) }],
      });
      await resumedAtStart(await offKernel.promise);
      c = client(t.daemon);
      c.subscribe(INDEX_TOPIC);
      await until(c, "interrupted summary", (m) => m.index.threads.has(threadId));
      const marked = c.model.index.threads.get(threadId);
      expect(marked?.interruptedAt).toBeNumber();
      expect(marked?.process.state).toBe("stopped");
      c.close();
      await t.stop();

      // With autoResume on (including under --no-pi), the thread resumes its original native session automatically.
      writeAutoResume(f.paths.dir, true);
      t = await f.launch(false, { userInit, pi: false });
      c = client(t.daemon);
      c.subscribe(INDEX_TOPIC);
      c.subscribe(threadTopic(threadId));
      await until(c, `${kind} auto-resumed reply`, (m) => {
        const state = m.thread(threadId)?.state;
        const summary = m.index.threads.get(threadId);
        return (
          summary?.interruptedAt == null &&
          state?.settled === true &&
          JSON.stringify(state.transcript).includes(expectedReply)
        );
      });
      const state = c.model.thread(threadId)?.state;
      expect(state?.session?.session_id).toBe(originalSessionId);
      if (holdPrompt === "open tools") {
        const missing = state?.transcript.flatMap(({ message }) =>
          message.role === "toolResult" && message.isError ? [message.toolCallId] : [],
        );
        expect(openIds).toHaveLength(256);
        expect(missing).toEqual(openIds);
      }
      expect(JSON.stringify(state?.transcript)).toContain(RESUME_NOTICE);
      expect(JSON.stringify(state?.transcript)).not.toContain("stopped before completing");
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  25_000,
);

// spec: DMN-2043, DMN-1734, DMN-1824
test("autoResume does not replay a native thread with an unresolved pending journal receipt", async () => {
  const f = configured();
  f.write([f.codex]);
  const userInit = writeAutoResume(f.paths.dir, true);
  let t = await f.launch(false, { userInit, pi: false });
  let c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
    const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
    if (!profile) throw new Error("Missing Codex profile");
    const { id: threadId } = await c.call("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: "full",
      prompt: "lost",
    });
    c.subscribe(threadTopic(threadId));
    await until(c, "lost turn error", (m) => {
      const state = m.thread(threadId)?.state;
      const tail = state?.transcript.at(-1)?.message;
      return state?.settled === true && tail?.role === "assistant" && tail.stopReason === "error";
    });
    const transcriptBefore = c.model.thread(threadId)?.state.transcript.map((item) => item.message);
    c.close();
    await t.stop();

    // Mark the thread interrupted as a crash/exit would, while its native journal still holds pending=1.
    const restarted = Promise.withResolvers<KernelContext>();
    const logs: string[] = [];
    t = await f.launch(false, {
      userInit,
      pi: false,
      log: (line) => logs.push(line),
      features: [
        {
          install: (k) => {
            k.threads.update(threadId, { interruptedAt: Date.now() });
            restarted.resolve(k);
          },
        },
      ],
    });
    const k = await restarted.promise;
    // Simulate a second start where the mark already existed at boot.
    await t.stop();
    const second = Promise.withResolvers<KernelContext>();
    t = await f.launch(false, {
      userInit,
      pi: false,
      log: (line) => logs.push(line),
      features: [{ install: (kernel) => second.resolve(kernel) }],
    });
    const k2 = await second.promise;
    await resumedAtStart(k2);
    expect(k2.threads.require(threadId).row.interruptedAt).toBeNumber();
    expect(logs.some((line) => line.includes(threadId) && line.includes("cannot resume"))).toBe(true);
    c = client(t.daemon);
    const state = await c.call("thread.state", { threadId });
    expect(state).toMatchObject({ transcript: transcriptBefore?.map((message) => ({ message })) });
    expect(JSON.stringify(state)).not.toContain(RESUME_NOTICE);
    void k;
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 25_000);

// spec: DMN-2043, DMN-1764, DMN-1771
test("autoResume skips archived threads, swarm threads, and Pi threads when --no-pi is active", async () => {
  const f = configured();
  f.write([f.codex]);
  const userInit = writeAutoResume(f.paths.dir, true);
  let t = await f.launch(true, { userInit });
  const c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
    const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
    if (!profile) throw new Error("Missing Codex profile");

    // 1. A Pi thread (will be skipped under pi: false).
    const piThread = await c.call("threads.create", { workspace: { id: workspaceId }, title: "Pi thread" });
    // 2. An archived native thread.
    const archived = await c.call("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: "full",
      prompt: "native-agent",
    });
    c.subscribe(threadTopic(archived.id));
    await until(c, "archived native turn settled", (m) => m.thread(archived.id)?.state.settled === true);
    await c.call("threads.archive", { threadId: archived.id });
    // 3. A swarm thread.
    const plan = SwarmPlan({
      version: 1,
      requestId: "skip-swarm",
      workspaceId,
      access: "full",
      slots: 1,
      depth: 2,
      retries: 1,
      pool: [{ name: "codex", offer: profile.offer }],
      tasks: [{ id: "one", goal: "native-agent" }],
    });
    const { runId } = await c.call("swarms.start", plan);
    const settledRun = await waitFor(
      c,
      runId,
      (v) => v.jobs[0]?.step.kind === "done" && Boolean(v.jobs[0].step.at.threadId),
    );
    const step = settledRun.jobs[0]?.step;
    const swarmThreadId = step?.kind === "done" ? step.at.threadId : "";
    expect(swarmThreadId).toBeTruthy();

    c.close();
    await t.stop();

    // Mark all three interrupted in the store, then restart with pi: false and autoResume: true.
    const setupKernel = Promise.withResolvers<KernelContext>();
    t = await f.launch(false, {
      userInit: writeAutoResume(f.paths.dir, false),
      pi: false,
      features: [{ install: (k) => setupKernel.resolve(k) }],
    });
    const sk = await setupKernel.promise;
    expect(sk.threads.require(archived.id).row.archivedAt).toBeNumber();
    const at = Date.now();
    for (const id of [piThread.id, archived.id, swarmThreadId]) sk.threads.update(id, { interruptedAt: at });
    await t.stop();

    writeAutoResume(f.paths.dir, true);
    const resumedKernel = Promise.withResolvers<KernelContext>();
    t = await f.launch(false, {
      userInit,
      pi: false,
      features: [{ install: (k) => resumedKernel.resolve(k) }],
    });
    const rk = await resumedKernel.promise;
    await resumedAtStart(rk);
    for (const id of [piThread.id, archived.id, swarmThreadId]) {
      const thread = rk.threads.require(id);
      expect(thread.row.interruptedAt).toBe(at);
      expect(thread.hostState).toBe("stopped");
    }
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 25_000);
