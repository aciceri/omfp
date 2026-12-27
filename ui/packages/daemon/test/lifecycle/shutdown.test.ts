// Shutting the daemon down on fake thread hosts: the library stop refuses new connections, closes the open ones,
// marks the threads whose work it cuts (a running turn, a background job) and no other, stops every host for good,
// kills jobs (one ignoring SIGTERM gets its SIGKILL before the stop ends) and keeps the marks through a restart;
// `main.ts` stops the same way on SIGTERM and exits 0, and a second signal during the stop exits at once with 1.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type JobState, PROTOCOL_VERSION, type ServerFrame } from "@omfp/protocol";
import type { JobTopic } from "../../src/features/jobs/engine.ts";
import type { CallContext } from "../../src/kernel/context.ts";
import { DRAIN_MS, STOP_GRACE_MS } from "../../src/kernel/daemon.ts";
import type { EventLog } from "../../src/kernel/event-log.ts";
import type { ThreadRuntime } from "../../src/kernel/threads.ts";
import { untilLog } from "../jobs/support.ts";
import { RawSocket, resultOf, within } from "../kernel/support.ts";
import { cleanup } from "../threads/support.ts";
import { answered, created, type Lifecycle, lifecycle } from "./support.ts";

afterEach(cleanup);

/** Has `thread`'s agent start `command` in the background (AGT-320); answers its topic's log. */
async function agentJob(life: Lifecycle, thread: ThreadRuntime, command: string): Promise<EventLog<unknown, JobTopic>> {
  const agent: CallContext = {
    client: `thread/${thread.id}`,
    connection: null,
    principal: { kind: "agent", threadId: thread.id },
  };
  const job = (await life.k.methods.call("jobs.start", { workspaceId: life.workspaceId, command }, agent)) as {
    id: string;
  };
  return (await life.k.topics.open(`job/${job.id}`)) as EventLog<unknown, JobTopic>;
}

/** Whether process `pid` exists. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// spec: DMN-1120
// spec: DMN-1121
// spec: DMN-371
// spec: DMN-1071
test("a stop closes connections, marks the cut work, kills jobs for good and keeps the marks", async () => {
  const life = await lifecycle();
  const busy = await created(life, "hello");
  const idle = await created(life, "hello");
  const waiting = await created(life, "hello");
  for (const thread of [busy, idle, waiting]) await answered(life.k, thread, 2);
  busy.push({ kind: "pi", event: { type: "agent_start" } });
  // The shell, its group's leader, says its pid; it and its `sleep` ignore SIGTERM.
  const job = await agentJob(life, waiting, "trap '' TERM; echo $$; sleep 30");
  await untilLog(job, "the job's pid", (state) => state.lineCount > 0);
  const pid = Number(job.state.text(100));

  const stopping = life.test.daemon.stop();
  expect(life.test.daemon.stop()).toBe(stopping);
  await stopping;
  expect((await life.raw.closed).code).toBe(1001);
  expect(alive(pid)).toBe(false);
  await expect(RawSocket.open(life.test.daemon.url)).rejects.toThrow();
  expect(busy.hostState).toBe("stopped");
  await expect(busy.start()).rejects.toThrow("the daemon is shutting down");

  const again = await lifecycle({}, life.test);
  const mark = (thread: ThreadRuntime) => again.k.threads.require(thread.id).row.interruptedAt;
  expect(mark(busy)).toBeNumber();
  expect(mark(waiting)).toBeNumber();
  expect(mark(idle)).toBeNull();
  expect(again.k.threads.require(busy.id).hostState).toBe("stopped");
});

/** Runs `main.ts` with the fake hosts and one workspace in a temporary directory, hands `work` a raw socket of it. */
async function withMain(
  work: (daemon: Bun.Subprocess, raw: RawSocket, hello: unknown) => Promise<void>,
  pi = true,
): Promise<void> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-lifecycle-")));
  mkdirSync(join(dir, "workspace"));
  const fixture = (name: string) => new URL(`../fixtures/${name}`, import.meta.url).pathname;
  const daemon = Bun.spawn(
    [
      process.execPath,
      new URL("../../src/main.ts", import.meta.url).pathname,
      ...["--data", join(dir, "data"), "--home", join(dir, "home"), "--config", join(dir, "config")],
      ...["--workspace", join(dir, "workspace"), "--listen", "127.0.0.1:0", "--token", "lifecycle-token"],
      ...(pi ? ["--thread-host", fixture("fake-thread-host.ts")] : ["--no-pi"]),
      "--workspace-host",
      fixture("fake-workspace-host.ts"),
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  try {
    const first = await within("the daemon's address", daemon.stdout.getReader().read());
    const [url] = new TextDecoder().decode(first.value).trim().split(" ");
    const raw = await RawSocket.open(url ?? "");
    const hello = resultOf(
      await raw.request("system.hello", { token: "lifecycle-token", protocol: PROTOCOL_VERSION, client: "raw" }),
    );
    await work(daemon, raw, hello);
  } finally {
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
    await daemon.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}

// spec: DMN-1764
test("--no-pi omits Pi from the live protocol even when installed", async () => {
  await withMain(async (_daemon, raw, hello) => {
    expect(hello).toMatchObject({ methods: expect.arrayContaining(["harnesses.create"]) });
    expect(hello).not.toMatchObject({ methods: expect.arrayContaining(["threads.create"]) });
    const rejected = await raw.request("threads.create", { workspace: { new: { name: "inactive" } } });
    expect(rejected).toMatchObject({ error: { code: "bad_request" } });
    expect(resultOf(await raw.request("threads.list", {}))).toMatchObject({ threads: [] });
  }, false);
});

// spec: DMN-1120
test("SIGTERM stops main.ts gracefully: its connections close and it exits 0", async () => {
  await withMain(async (daemon, raw) => {
    daemon.kill("SIGTERM");
    expect(await within("the daemon to exit", daemon.exited)).toBe(0);
    expect((await raw.closed).code).toBe(1001);
  });
});

// spec: DMN-1713
test("a stop may run past a thread host's drain before main.ts exits anyway", () => {
  expect(STOP_GRACE_MS).toBe(25_000);
  expect(STOP_GRACE_MS).toBeGreaterThan(DRAIN_MS);
});

// spec: DMN-1122
test("a SIGINT right after SIGTERM, while main.ts waits for a stubborn job, exits at once with 1", async () => {
  await withMain(async (daemon, raw) => {
    const { workspaces } = resultOf(await raw.request("workspaces.list", {})) as { workspaces: { id: string }[] };
    const command = "trap '' TERM; echo $$; sleep 30";
    const job = resultOf(await raw.request("jobs.start", { workspaceId: workspaces[0]?.id, command })) as {
      id: string;
    };
    const topic = `job/${job.id}`;
    // The snapshot holds the pid when the shell said it already, else its `job_output` event follows.
    const subscribed = resultOf(await raw.request("subscribe", { topic })) as { state: JobState };
    const text = (frame: ServerFrame) =>
      frame.type === "event" &&
      frame.topic === topic &&
      typeof frame.event === "object" &&
      frame.event !== null &&
      "text" in frame.event &&
      typeof frame.event.text === "string"
        ? frame.event.text
        : undefined;
    const said = subscribed.state.lines[0]?.text;
    const pid = Number(said ?? text(await raw.next("the job's pid", (frame) => text(frame) !== undefined)));
    expect(pid).toBeGreaterThan(1);
    try {
      // The job ignores SIGTERM, so the stop the first signal begins lasts until its SIGKILL, 2 s later. Two different
      // signals sent back to back never merge, whatever the load: one begins the stop, the other cuts it short.
      daemon.kill("SIGTERM");
      daemon.kill("SIGINT");
      expect(await within("the daemon to exit", daemon.exited)).toBe(1);
    } finally {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // The daemon killed the job's group already.
      }
    }
  });
});
