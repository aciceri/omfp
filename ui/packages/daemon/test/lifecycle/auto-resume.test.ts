// Resuming interrupted turns without the user (`threads.autoResume`, declared in the user's init file, in a temporary
// config folder): at start every marked thread is resumed with its notice when on and stays marked when off, and a
// thread whose host crashed is resumed once its host runs again, at most `autoResumeCrashLimit` times within the
// window on the daemon's clock.

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoResumeSettings } from "../../src/features/settings.ts";
import { CRASH_RESUME_NOTICE, RESUME_NOTICE, resumedAtStart } from "../../src/features/threads/interrupted.ts";
import type { ThreadRuntime } from "../../src/kernel/threads.ts";
import { within } from "../kernel/support.ts";
import { cleanup } from "../threads/support.ts";
import { answered, created, lifecycle, transcript, untilThread } from "./support.ts";

const folders: string[] = [];

afterEach(async () => {
  await cleanup();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A config folder whose user init file declares `threads`; the daemon options pointing at it. */
function config(threads: Record<string, unknown>): { configDir: string; userInit: string } {
  const configDir = mkdtempSync(join(tmpdir(), "omfp-config-"));
  folders.push(configDir);
  const userInit = join(configDir, "init.ts");
  writeInit(userInit, threads);
  return { configDir, userInit };
}

function writeInit(userInit: string, threads: Record<string, unknown>): void {
  writeFileSync(userInit, `export default (ctx) => { ctx.settings({ threads: ${JSON.stringify(threads)} }); };`);
}

/** A daemon log that resolves `next(text)` on its first line containing `text` from then on. */
function logged(): { log: (line: string) => void; next: (text: string) => Promise<void> } {
  const waiting: { text: string; resolve: () => void }[] = [];
  return {
    log: (line) => {
      for (const wait of waiting.filter(({ text }) => line.includes(text))) {
        waiting.splice(waiting.indexOf(wait), 1);
        wait.resolve();
      }
    },
    next: (text) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      waiting.push({ text, resolve });
      return within(`a log line with ${text}`, promise);
    },
  };
}

/** Whether the thread's agent answered `notice`. */
const answeredNotice = (thread: ThreadRuntime, notice: string) =>
  transcript(thread).includes(`assistant: echo: ${notice}`);

/** Has the thread's host crash mid-turn as the kernel sees it, then run again: the events a supervisor restart makes. */
function crashAndRestart(thread: ThreadRuntime): void {
  thread.push({ kind: "pi", event: { type: "agent_start" } });
  thread.push({ kind: "process", state: { state: "failed", message: "the host crashed" } });
  thread.push({ kind: "process", state: { state: "running" } });
}

// spec: DMN-1228
test("at start the turns the last run interrupted are resumed with their notice when on, and stay marked when off", async () => {
  const options = config({ autoResume: false });
  const first = await lifecycle(options);
  const busy = await created(first, "hello");
  await answered(first.k, busy, 2);
  const child = first.k.threads.create({
    workspaceId: first.workspaceId,
    client: null,
    parent: { threadId: busy.id, readOnly: false },
  });
  await child.prompt({ text: "hello" });
  await answered(first.k, child, 2);
  for (const thread of [busy, child]) thread.push({ kind: "pi", event: { type: "agent_start" } });
  await first.test.daemon.stop();

  const off = await lifecycle(options, first.test);
  expect((await autoResumeSettings(off.k)).enabled).toBe(false);
  for (const { id } of [busy, child]) {
    const marked = off.k.threads.require(id);
    expect(marked.row.interruptedAt).toBeNumber();
    expect(marked.hostState).toBe("stopped");
  }
  await off.test.daemon.stop();

  writeInit(options.userInit, { autoResume: true });
  const on = await lifecycle(options, first.test);
  for (const { id } of [busy, child]) {
    const resumed = on.k.threads.require(id);
    await untilThread(on.k, resumed, "the resumed answer", (thread) => answeredNotice(thread, RESUME_NOTICE));
    expect(resumed.row.interruptedAt).toBeNull();
    expect(transcript(resumed).filter((line) => line === `user: ${RESUME_NOTICE}`)).toHaveLength(1);
  }
});

// spec: DMN-1714, DMN-1370, DMN-1228
test("declared workspaces recover cut runs and resume both fresh and surviving marks", async () => {
  const first = await lifecycle();
  const cut = first.k.threads.create({ workspaceId: first.workspaceId, client: null });
  const marked = first.k.threads.create({ workspaceId: first.workspaceId, client: null });
  first.k.threads.update(marked.id, { interruptedAt: 123 });
  await first.test.stop();
  // What a kill would leave in the store.
  {
    using db = new Database(join(first.test.dataDir, "omfp.sqlite"));
    db.run("INSERT INTO thread_runs (thread_id, started_at) VALUES (?, 1)", [cut.id]);
  }
  const [outside, ...workspaces] = first.test.workspaces;
  const options = { ...config({}), workspaces };
  for (const autoResume of [false, true]) {
    writeFileSync(
      options.userInit,
      `export default ctx => {
        ctx.workspaces.local(${JSON.stringify(outside)});
        ctx.settings({threads: {autoResume: ${autoResume}}});
      }`,
    );
    const { k, test } = await lifecycle(options, first.test);
    await within("startup recovery", resumedAtStart(k));
    if (!autoResume) {
      expect(k.threads.require(marked.id).row.interruptedAt).toBe(123);
      expect(k.threads.require(cut.id).row.interruptedAt).toBeNumber();
    } else {
      for (const { id } of [marked, cut]) {
        const thread = k.threads.require(id);
        expect(thread.row.interruptedAt).toBeNull();
        await untilThread(k, thread, "the resumed answer", (t) => answeredNotice(t, RESUME_NOTICE));
        expect(transcript(thread).filter((line) => line === `user: ${RESUME_NOTICE}`)).toHaveLength(1);
      }
    }
    await test.stop();
  }
});

// spec: DMN-1370, DMN-1228
test("startup recovery leaves a new run started during user init alone", async () => {
  let id = "";
  const { k } = await lifecycle({
    ...config({ autoResume: true }),
    features: [
      {
        install(kernel) {
          const workspaceId = kernel.workspaces.list()[0]?.id ?? "";
          const thread = kernel.threads.create({ workspaceId, client: null });
          id = thread.id;
          thread.push({ kind: "pi", event: { type: "agent_start" } });
        },
      },
    ],
  });
  await within("startup recovery", resumedAtStart(k));
  expect(k.threads.require(id).row.interruptedAt).toBeNull();
  expect(k.store.db.query("SELECT thread_id FROM thread_runs").all()).toEqual([{ thread_id: id }]);
});

// spec: DMN-1228
test("a user host whose first start misses its deadline still decides, once its restart loaded the file", async () => {
  const options = config({ autoResume: true });
  const marker = join(options.configDir, "slow-once");
  // The first load outlasts the supervisor's real start deadline (2 s in the tests' timing): no clock drives it.
  writeFileSync(
    options.userInit,
    `import { existsSync, writeFileSync } from "node:fs";
if (!existsSync(${JSON.stringify(marker)})) {
  writeFileSync(${JSON.stringify(marker)}, "");
  const end = Date.now() + 2_500;
  while (Date.now() < end) {}
}
export default (ctx) => { ctx.settings({ threads: { autoResume: true } }); };`,
  );
  const logs = logged();
  const restarting = logs.next("user host error");
  const life = await lifecycle({ ...options, log: logs.log });
  expect((await autoResumeSettings(life.k)).enabled).toBe(true);
  await restarting;
}, 15_000);

// spec: DMN-1229
test("a crashed host's turn is resumed once it runs again, at most the limit of times within the window", async () => {
  const logs = logged();
  const threads = { autoResume: true, autoResumeCrashLimit: 2, autoResumeCrashWindowMinutes: 5 };
  const life = await lifecycle({ ...config(threads), log: logs.log, idleTimeoutMs: 0 });
  // A real crash mid-turn: the fake host throws right after accepting `crash`, its supervisor restarts it.
  const thread = await created(life, "hello");
  await answered(life.k, thread, 2);
  thread.push({ kind: "pi", event: { type: "agent_start" } });
  await thread.prompt({ text: "crash" });
  await untilThread(life.k, thread, "the first resume", (t) => answeredNotice(t, CRASH_RESUME_NOTICE));
  expect(thread.row.interruptedAt).toBeNull();
  const notices = () => transcript(thread).filter((line) => line === `user: ${CRASH_RESUME_NOTICE}`).length;
  await untilThread(life.k, thread, "the answer to settle", (t) => t.state.settled);

  crashAndRestart(thread);
  await untilThread(life.k, thread, "the second resume", () => notices() === 2 && thread.state.settled);
  expect(thread.row.interruptedAt).toBeNull();

  // The limit reached within the window: the mark stays for the user.
  const left = logs.next("keeps crashing");
  crashAndRestart(thread);
  await left;
  expect(thread.row.interruptedAt).toBeNumber();
  expect(notices()).toBe(2);

  // Past the window the count starts over.
  life.clock.advance(5 * 60_000);
  crashAndRestart(thread);
  await untilThread(life.k, thread, "the resume after the window", () => notices() === 3);
  expect(thread.row.interruptedAt).toBeNull();
});
