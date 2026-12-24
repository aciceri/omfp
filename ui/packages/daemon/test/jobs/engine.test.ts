// The job engine on its own: a job printing only empty lines keeps a bounded state (DMN-080); a job whose shell
// finished but left a child in its process group (its output redirected, so the job's own outputs closed) still has
// that child killed by `kill` and by the shutdown (DMN-081). The child writes into a FIFO the test reads: its end of
// file is the child's death.

import { afterEach, expect, test } from "bun:test";
import { createReadStream, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FINISHED_KEPT,
  JobEngine,
  JobTopic,
  KEPT_TEXT_BYTES,
  LINE_OVERHEAD,
  LineSplitter,
} from "../../src/features/jobs/engine.ts";
import { EventLog } from "../../src/kernel/event-log.ts";
import { within } from "../kernel/support.ts";

const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function setup(): { jobs: JobEngine; folder: string } {
  const folder = mkdtempSync(join(tmpdir(), "omfp-engine-"));
  folders.push(folder);
  const logs = <E, S>(name: string, state: S, apply: (state: S, event: E) => S, capacity = 0) =>
    new EventLog<E, S>(name, "epoch", state, apply, capacity);
  return { jobs: new JobEngine(logs), folder };
}

/**
 * Starts a job that leaves `sleep 120` in its group, writing into a FIFO, and waits until the job finished; answers
 * the job's id and a promise of the FIFO's end of file (the child's death).
 */
async function leftover(jobs: JobEngine, folder: string): Promise<{ id: string; died: Promise<void> }> {
  const fifo = join(folder, "child");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  const { promise: died, resolve } = Promise.withResolvers<void>();
  createReadStream(fifo)
    .on("data", () => {})
    .on("close", () => resolve());
  const ended = Promise.withResolvers<void>();
  jobs.onEnded(() => ended.resolve());
  const { id } = jobs.start({ workspaceId: "w", folder, command: `sleep 120 </dev/null >${fifo} 2>&1 &` });
  await within("the job to finish", ended.promise);
  return { id, died };
}

// spec: DMN-081
test("jobs.kill reaches a finished job's child left in its group", async () => {
  const { jobs, folder } = setup();
  const { id, died } = await leftover(jobs, folder);
  jobs.kill(id);
  await within("the child to die", died);
  // The job keeps how it ended: only its leftover went.
  expect(jobs.require(id).killed).toBe(false);
});

// spec: DMN-081
test("the shutdown kills a finished job's child left in its group", async () => {
  const { jobs, folder } = setup();
  const { died } = await leftover(jobs, folder);
  await jobs.close();
  await within("the child to die", died);
});

// spec: DMN-081
test("a finished job past the kept history lingers while its leftover runs, and the shutdown still kills it", async () => {
  const { jobs, folder } = setup();
  const { id, died } = await leftover(jobs, folder);
  for (let n = 0; n <= FINISHED_KEPT; n++) {
    const ended = Promise.withResolvers<void>();
    const stop = jobs.onEnded(() => ended.resolve());
    jobs.start({ workspaceId: "w", folder, command: "true" });
    await within("a quick job to finish", ended.promise);
    stop();
  }
  // Past the 32 kept finished jobs, yet still reachable while its child runs.
  expect(jobs.get(id)?.finished).toBe(true);
  await jobs.close();
  await within("the child to die", died);
});

// spec: AGT-549
test("a drain with a held output cannot confirm a free slot after the deadline", async () => {
  const { jobs, folder } = setup();
  // A separate group holds the pipe for five seconds, beyond the three-second drain deadline.
  const child =
    'const child = Bun.spawn(["sleep","5"], { detached: true, stdout: "inherit" }); console.log("ready"); await child.exited';
  const ready = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  jobs.onOutput(() => ready.resolve());
  jobs.onEnded(() => ended.resolve());
  jobs.start({ workspaceId: "w", folder, startedBy: "owner", command: `bun -e '${child}'` });
  try {
    await within("the job to hand off its output", ready.promise);
    expect(await jobs.killStartedBy("owner")).toBe(false);
    expect(jobs.busy("owner")).toBe(true);
    await within("the inherited pipe to close", ended.promise);
    expect(jobs.busy("owner")).toBe(false);
    expect(await jobs.killStartedBy("owner")).toBe(true);
  } finally {
    await jobs.close();
  }
}, 15000);

// spec: DMN-1451
// spec-platform: linux
test.skipIf(process.platform !== "linux")("an agent's job starts with the maximum OOM score adjustment", async () => {
  const { jobs, folder } = setup();
  const ended = Promise.withResolvers<void>();
  jobs.onEnded(() => ended.resolve());
  const { id } = jobs.start({
    workspaceId: "w",
    folder,
    startedBy: "thread",
    command: "IFS= read -r score < /proc/self/oom_score_adj; printf '%s\\n' \"$score\"",
  });
  await within("the job to report its OOM score adjustment", ended.promise);
  expect(jobs.require(id).log.state.lines).toEqual([{ stream: "stdout", text: "1000" }]);
  await jobs.close();
});

// spec: DMN-080
test("a job printing only empty lines keeps a bounded state", () => {
  const topic = new JobTopic({
    id: "j",
    workspaceId: "w",
    command: "yes ''",
    startedAt: 0,
    status: { state: "running" },
  });
  const lines = new LineSplitter((text) => topic.push({ stream: "stdout", text }));
  lines.push(new Uint8Array(200_000).fill(10));
  const kept = topic.lines.length;
  expect(kept).toBe(Math.floor(KEPT_TEXT_BYTES / LINE_OVERHEAD));
  expect(topic.dropped).toBe(200_000 - kept);
  expect(topic.lineCount).toBe(200_000);
  expect(JSON.stringify(topic).length).toBeLessThan(2 * KEPT_TEXT_BYTES);
});

// spec: DMN-215, AGT-539
test("the shutdown waits for a replaced job that ignores SIGTERM to be killed", async () => {
  const { jobs, folder } = setup();
  const old = jobs.start({
    workspaceId: "w",
    folder,
    startedBy: "first",
    command: "trap '' TERM; echo ready; sleep 120",
  });
  const replaced = jobs.require(old.id);
  expect(jobs.busy("first")).toBe(true);
  expect(jobs.busy("other")).toBe(false);
  const ready = Promise.withResolvers<void>();
  const stop = jobs.onOutput((job) => {
    if (job === replaced) ready.resolve();
  });
  await within("the job to trap SIGTERM", ready.promise);
  stop();
  jobs.start({ workspaceId: "w", folder, command: "true", replaces: old.id });
  expect(jobs.get(old.id)).toBeUndefined();
  expect(jobs.busy("first")).toBe(true);
  await jobs.close();
  expect(jobs.busy("first")).toBe(false);
  // Its SIGTERM was ignored: only the SIGKILL the shutdown waited for ended it.
  expect(replaced.finished).toBe(true);
  expect(replaced.log.state.job.status).toMatchObject({ state: "exited", signal: 9 });
});
