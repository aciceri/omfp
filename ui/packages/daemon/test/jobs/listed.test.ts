// The jobs a thread's summary lists (PRT-354), from a job engine of its own on a clock that ticks once per reading:
// the running ones and the newest ended ones, in the order they started.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobEngine } from "../../src/features/jobs/engine.ts";
import { listedJobs } from "../../src/features/jobs/listed.ts";
import { EventLog } from "../../src/kernel/event-log.ts";
import { within } from "../kernel/support.ts";

const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

// spec: PRT-354
test("a summary lists the running jobs and the newest ended ones of its thread only, in the order they started", async () => {
  const folder = mkdtempSync(join(tmpdir(), "omfp-listed-"));
  folders.push(folder);
  let tick = 0;
  const logs = <E, S>(name: string, state: S, apply: (state: S, event: E) => S, capacity = 0) =>
    new EventLog<E, S>(name, "epoch", state, apply, capacity);
  const jobs = new JobEngine(logs, () => ++tick);
  const ended = new Map<string, () => void>();
  jobs.onEnded((job) => ended.get(job.id)?.());
  const run = async (command: string, startedBy = "t") => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const { id } = jobs.start({ workspaceId: "w", folder, command, startedBy });
    ended.set(id, resolve);
    await within(`${command} to end`, promise);
    return id;
  };
  const waiting = jobs.start({ workspaceId: "w", folder, command: "sleep 30", startedBy: "t" }).id;
  const exits: string[] = [];
  for (const code of [0, 1, 2, 3]) exits.push(await run(`exit ${code}`));
  await run("true", "other");

  expect(listedJobs(jobs.ofThread("t"))).toEqual([
    { jobId: waiting, command: "sleep 30", state: "running", exitCode: null },
    ...exits.slice(1).map((jobId, index) => ({
      jobId,
      command: `exit ${index + 1}`,
      state: "failed" as const,
      exitCode: index + 1,
    })),
  ]);
  await jobs.close();
});
