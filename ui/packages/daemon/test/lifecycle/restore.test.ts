// Real thread and workspace hosts (pi sessions on a scripted model, an init.ts declaring a service): a host the idle
// reaper stopped resumes its session on the next prompt; a restarted daemon shows the thread from its session file
// without starting its host, resumes it on demand, and runs the workspace's init.ts again, so its service runs again.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobsState, ServerFrame } from "@omfp/protocol";
import type { DaemonOptions } from "../../src/index.ts";
import type { EventLog } from "../../src/kernel/event-log.ts";
import type { ThreadRuntime } from "../../src/kernel/threads.ts";
import { untilLog } from "../jobs/support.ts";
import { resultOf } from "../kernel/support.ts";
import { cleanup } from "../threads/support.ts";
import { answered, created, IDLE_MS, type Lifecycle, lifecycle, ORIGIN, transcript } from "./support.ts";

const folders: string[] = [];
afterEach(async () => {
  await cleanup();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
// Real hosts: a few starts and model turns.
setDefaultTimeout(30_000);

const SERVICE = `import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context) {
  ctx.jobs.define("svc", { command: "sleep 30", trigger: "service" });
}
`;

/** Waits until the workspace's service has a running run; answers its id. */
async function serviceRuns(life: Lifecycle): Promise<string> {
  const log = (await life.k.topics.open(`jobs/${life.workspaceId}`)) as EventLog<unknown, JobsState>;
  const svc = () => log.state.jobs.find((job) => job.name === "svc");
  await untilLog(log, "the service to run", () => svc()?.status === "running");
  return svc()?.run?.id ?? "";
}

/** Prompts `thread` through the protocol and waits for the agent's answer to it. */
async function prompt(life: Lifecycle, thread: ThreadRuntime, text: string, messages: number): Promise<void> {
  resultOf(await life.raw.request("thread.prompt", { threadId: thread.id, text }));
  await answered(life.k, thread, messages);
}

// spec: DMN-034
// spec: DMN-070
// spec: DMN-032
// spec: DMN-371
// spec: DMN-326
test("a reaped host resumes its session; a restart resumes threads on demand and runs services again", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-lifecycle-")));
  folders.push(folder);
  mkdirSync(join(folder, ".omfp"));
  writeFileSync(join(folder, ".omfp", "init.ts"), SERVICE);
  const real: Partial<DaemonOptions> = {
    workspaces: [folder],
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    model: { faux: new URL("../threads/faux-ops.ts", import.meta.url).pathname },
    timing: { deadlineMs: 10_000, heartbeatMs: 1_000, maxRestarts: 3, restartWindowMs: 60_000 },
  };
  const life = await lifecycle(real);
  const firstService = await serviceRuns(life);
  resultOf(await life.raw.request("subscribe", { topic: "index" }));
  const thread = await created(life, "hello");
  await answered(life.k, thread, 2);
  // The first message asks for a title: a call of the host the reaper waits for.
  const titled = (frame: ServerFrame) =>
    frame.type === "event" &&
    frame.topic === "index" &&
    frame.event.kind === "thread_upserted" &&
    frame.event.thread.id === thread.id &&
    frame.event.thread.titleSource === "generated";
  await life.raw.next("the generated title", titled);

  life.clock.set(ORIGIN + IDLE_MS);
  expect(thread.hostState).toBe("stopped");
  await prompt(life, thread, "again", 4);
  expect(transcript(thread)).toEqual([
    "user: hello",
    "assistant: you said hello",
    "user: again",
    "assistant: you said again",
  ]);

  await life.test.daemon.stop();
  const restarted = await lifecycle(real, life.test);
  const back = restarted.k.threads.require(thread.id);
  resultOf(await restarted.raw.request("subscribe", { topic: `thread/${thread.id}` }));
  expect(back.hostState).toBe("stopped");
  expect(transcript(back)).toHaveLength(4);
  expect(await serviceRuns(restarted)).not.toBe(firstService);
  await prompt(restarted, back, "third", 6);
  expect(transcript(back).slice(-2)).toEqual(["user: third", "assistant: you said third"]);
});
