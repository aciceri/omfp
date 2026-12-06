// The declared-jobs runtime on a manual clock against a daemon with the fake hosts: schedules and missed times, a
// service restarted on failure with backoff, prompt jobs making and reusing threads, the one-run rule, the stored runs
// and `jobs.enable`'s override.

import { afterEach, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { JobDefinition, JobsState, JobView } from "@omfp/protocol";
import type { Registry } from "../../src/contracts.ts";
import { approvalMode } from "../../src/features/approvals.ts";
import { type Clock, systemClock } from "../../src/features/jobs/clock.ts";
import { BACKOFF_FIRST_MS, DeclaredJobs } from "../../src/features/jobs/declared.ts";
import { JobEngine } from "../../src/features/jobs/engine.ts";
import { RunStore } from "../../src/features/jobs/store.ts";
import { telemetryConfig } from "../../src/telemetry/config.ts";
import { configureTelemetry, shutdownTelemetry } from "../../src/telemetry/sdk.ts";
import { within } from "../kernel/support.ts";
import { Collector, TEST_VERSIONS } from "../telemetry/collector.ts";
import { declaredOn, job, jobsDaemon, ManualClock, ORIGIN, stopDaemons, untilLog } from "./support.ts";

const MINUTE = 60_000;

afterEach(stopDaemons);

function registry(
  jobs: Record<string, JobDefinition>,
  errors: Registry["errors"] = [],
): Pick<Registry, "jobs" | "errors"> {
  return { jobs: Object.entries(jobs).map(([name, def]) => ({ name, job: def, run: false, origin: "test" })), errors };
}

function view(state: JobsState, name: string): JobView {
  const found = state.jobs.find((kept) => kept.name === name);
  if (found === undefined) throw new Error(`no job ${name} in ${JSON.stringify(state)}`);
  return found;
}

async function setup(overrides: Parameters<typeof jobsDaemon>[0] = {}) {
  const daemon = await jobsDaemon(overrides);
  const clock = new ManualClock(ORIGIN);
  const { declared, engine } = declaredOn(daemon.k, clock);
  const workspaceId = daemon.workspaceIds[0] ?? "";
  return { ...daemon, clock, declared, engine, workspaceId, log: declared.log(workspaceId) };
}

// spec: DMN-323
// spec: DMN-336
// spec: DMN-330
// spec: PRT-200
// spec: PRT-203
test("a schedule runs at its times, publishes its next time and keeps its runs", async () => {
  const s = await setup();
  s.declared.apply(
    s.workspaceId,
    registry({ tick: job({ command: "echo tick", trigger: "schedule", schedule: "*/5 * * * *" }) }),
  );
  expect(view(s.log.state, "tick")).toMatchObject({ status: "idle", nextAt: ORIGIN + 5 * MINUTE, run: null });

  s.clock.set(ORIGIN + 5 * MINUTE);
  await untilLog(s.log, "the scheduled run to end", (state) => view(state, "tick").lastRun?.status === "succeeded");
  const tick = view(s.log.state, "tick");
  expect(tick.nextAt).toBe(ORIGIN + 10 * MINUTE);
  expect(tick.lastRun).toMatchObject({ trigger: "schedule", job: "tick", command: "echo tick", exitCode: 0 });
  const runId = tick.lastRun?.id ?? "";
  expect(s.engine.get(runId)?.log.state.lines).toEqual([{ stream: "stdout", text: "tick" }]);

  const { runs, more } = s.declared.runs(s.workspaceId, "tick", undefined, undefined);
  expect(more).toBe(false);
  expect(runs.map((run) => [run.id, run.status, run.startedAt])).toEqual([[runId, "succeeded", ORIGIN + 5 * MINUTE]]);
  // The stored lines serve `job/<id>` once the engine forgot the run.
  expect(s.declared.storedLog(runId)?.state.lines).toEqual([{ stream: "stdout", text: "tick" }]);
});

// spec: DMN-325
test("times reached late are missed: skipped, or run once with trigger missed", async () => {
  const s = await setup();
  s.declared.apply(
    s.workspaceId,
    registry({
      skipper: job({ command: "true", trigger: "schedule", schedule: "*/10 * * * *" }),
      catcher: job({ command: "true", trigger: "schedule", schedule: "*/10 * * * *", missed: "run" }),
    }),
  );
  // The host sleeps through 08:10, 08:20 and 08:30 and wakes at 08:31.
  s.clock.jump(ORIGIN + 31 * MINUTE);
  await untilLog(s.log, "the catch-up run", (state) => view(state, "catcher").lastRun?.status === "succeeded");
  expect(view(s.log.state, "catcher").lastRun?.trigger).toBe("missed");
  expect(s.declared.runs(s.workspaceId, "catcher", undefined, undefined).runs).toHaveLength(1);
  const skipper = view(s.log.state, "skipper");
  expect(skipper.lastRun).toBeNull();
  expect(skipper.nextAt).toBe(ORIGIN + 40 * MINUTE);
  expect(s.declared.runs(s.workspaceId, "skipper", undefined, undefined).runs).toEqual([]);
});

// spec: DMN-326
// spec: DMN-327
test("a service failing is restarted after a doubling backoff, and stays stopped once it exits cleanly", async () => {
  const s = await setup();
  s.declared.apply(s.workspaceId, registry({ api: job({ command: "echo up; exit 3", trigger: "service" }) }));
  await untilLog(s.log, "the first run to fail", (state) => view(state, "api").status === "waiting");
  const first = view(s.log.state, "api");
  expect(first.lastRun).toMatchObject({ trigger: "service", status: "failed", exitCode: 3 });
  expect(first.nextAt).toBe(ORIGIN + BACKOFF_FIRST_MS);

  s.clock.advance(BACKOFF_FIRST_MS);
  await untilLog(
    s.log,
    "the restart to fail again",
    (state) => view(state, "api").status === "waiting" && view(state, "api").lastRun?.id !== first.lastRun?.id,
  );
  expect(view(s.log.state, "api").nextAt).toBe(s.clock.now() + 2 * BACKOFF_FIRST_MS);

  // Changed while waiting: the next start runs the new command, which exits 0, so `on-failure` stops it.
  s.declared.apply(s.workspaceId, registry({ api: job({ command: "exit 0", trigger: "service" }) }));
  s.clock.advance(2 * BACKOFF_FIRST_MS);
  await untilLog(s.log, "the service to stop", (state) => view(state, "api").status === "stopped");
  expect(view(s.log.state, "api").lastRun).toMatchObject({ status: "succeeded", command: "exit 0" });
  expect(s.declared.runs(s.workspaceId, "api", undefined, undefined).runs.map((run) => run.status)).toEqual([
    "succeeded",
    "failed",
    "failed",
  ]);
});

// spec: DMN-324
// spec: PRT-204
test("a job runs once at a time: by hand it is a conflict, a due time records a skipped run", async () => {
  const s = await setup();
  const flag = `${s.test.workspaces[0]}/go`;
  s.declared.apply(
    s.workspaceId,
    registry({
      slow: job({ command: `while [ ! -e ${flag} ]; do sleep 0.02; done`, trigger: "schedule", schedule: "* * * * *" }),
    }),
  );
  const run = await s.declared.run(s.workspaceId, "slow", { kind: "user" });
  expect(run).toMatchObject({ trigger: "manual", status: "running", startedBy: { kind: "user" } });
  await expect(s.declared.run(s.workspaceId, "slow", { kind: "user" })).rejects.toMatchObject({ code: "conflict" });
  s.clock.set(ORIGIN + MINUTE);
  await untilLog(
    s.log,
    "the skipped run",
    () => s.declared.runs(s.workspaceId, "slow", undefined, undefined).runs.length === 2,
  );
  expect(s.declared.runs(s.workspaceId, "slow", undefined, undefined).runs[0]).toMatchObject({
    status: "skipped",
    reason: "running",
    trigger: "schedule",
  });
  await Bun.write(flag, "");
  await untilLog(s.log, "the run to end", (state) => view(state, "slow").lastRun?.id === run.id);
});

// spec: DMN-992
// spec: DMN-334
// spec: PRT-209
test("a prompt job makes a thread per run, or reuses its own thread", async () => {
  const s = await setup();
  s.declared.apply(
    s.workspaceId,
    registry({
      digest: job({ prompt: { text: "summarize the news", thread: "new" } }),
      daily: job({ prompt: { text: "standup", thread: "reuse" } }),
    }),
  );
  const run = await s.declared.run(s.workspaceId, "digest", { kind: "user" });
  expect(run).toMatchObject({ status: "running", command: null });
  const thread = s.k.threads.require(run.threadId ?? "");
  expect(thread.row).toMatchObject({
    title: "digest · 2026-11-16 08:00",
    client: null,
    createdBy: { kind: "job", job: "digest" },
    workspaceId: s.workspaceId,
  });
  await untilLog(s.log, "the prompt run to end", (state) => view(state, "digest").lastRun?.status === "succeeded");
  const said = thread.state.transcript.map((entry) => entry.message.content);
  expect(JSON.stringify(said)).toContain("echo: summarize the news");

  const first = await s.declared.run(s.workspaceId, "daily", { kind: "user" });
  await untilLog(s.log, "the first reuse run", (state) => view(state, "daily").lastRun?.id === first.id);
  const second = await s.declared.run(s.workspaceId, "daily", { kind: "user" });
  expect(second.threadId).toBe(first.threadId);
  expect(s.k.threads.require(first.threadId ?? "").row.title).toBe("daily");
  await untilLog(s.log, "the second reuse run", (state) => view(state, "daily").lastRun?.id === second.id);
  expect(view(s.log.state, "daily").lastRun?.status).toBe("succeeded");
  // An archived thread is not reused: the next run makes a new one, kept from then on.
  s.k.threads.update(first.threadId ?? "", { archivedAt: s.clock.now() });
  const third = await s.declared.run(s.workspaceId, "daily", { kind: "user" });
  expect(third.threadId).not.toBe(first.threadId);
  await untilLog(s.log, "the third reuse run", (state) => view(state, "daily").lastRun?.id === third.id);
  const fourth = await s.declared.run(s.workspaceId, "daily", { kind: "user" });
  expect(fourth.threadId).toBe(third.threadId);
  await untilLog(s.log, "the fourth reuse run", (state) => view(state, "daily").lastRun?.id === fourth.id);
});

// spec: PRT-350
// spec: DMN-990
test("jobs.enable overrides a declaration until it changes; a removed job is torn down", async () => {
  const s = await setup();
  const tick = job({ command: "true", trigger: "schedule", schedule: "0 9 * * *" });
  s.declared.apply(s.workspaceId, registry({ tick }));
  expect(s.declared.enable(s.workspaceId, "tick", false)).toMatchObject({ status: "disabled", nextAt: null });
  // The same declaration again (a reload): the override stays.
  s.declared.apply(s.workspaceId, registry({ tick }));
  expect(view(s.log.state, "tick").status).toBe("disabled");
  await expect(s.declared.run(s.workspaceId, "tick", { kind: "user" })).rejects.toMatchObject({ code: "conflict" });
  // A changed declaration drops it.
  s.declared.apply(s.workspaceId, registry({ tick: { ...tick, description: "every morning" } }));
  expect(view(s.log.state, "tick")).toMatchObject({ status: "idle", nextAt: ORIGIN + 60 * MINUTE });
  // Init files that failed and invalid schedules are the state's error; counts follow (PRT-210).
  s.declared.apply(
    s.workspaceId,
    registry({ bad: job({ command: "true", trigger: "schedule", schedule: "61 * * * *" }) }, [
      { file: "/w/.omfp/init.ts", message: "boom" },
    ]),
  );
  expect(s.log.state.jobs.map((kept) => kept.name)).toEqual(["bad"]);
  expect(s.log.state.error).toBe("/w/.omfp/init.ts: boom\njobs.bad.schedule: minute: 61 is out of range 0-59");
  expect(s.declared.counts(s.workspaceId)).toMatchObject({ total: 1, schedule: 1, error: true });
});

// spec: DMN-993
test("a prompt job's settings apply to the thread it makes; a thread that cannot take them is not kept", async () => {
  const s = await setup();
  s.declared.apply(
    s.workspaceId,
    registry({
      careful: job({ prompt: { text: "review", thread: "new", approvalMode: "always-ask" } }),
      odd: job({ prompt: { text: "review", thread: "new", model: "no-provider" } }),
    }),
  );
  const run = await s.declared.run(s.workspaceId, "careful", { kind: "user" });
  expect(approvalMode(s.k, run.threadId ?? "")).toBe("always-ask");
  await untilLog(s.log, "the careful run to end", (state) => view(state, "careful").lastRun?.id === run.id);

  const before = s.k.threads.list().length;
  await expect(s.declared.run(s.workspaceId, "odd", { kind: "user" })).rejects.toMatchObject({ code: "bad_request" });
  expect(s.k.threads.list()).toHaveLength(before);
  // Nor its folder.
  const kept = s.k.threads.list().map((thread) => thread.id);
  const folders = readdirSync(join(s.k.paths.dataDir, "threads"));
  expect(folders.filter((folder) => !kept.includes(folder))).toEqual([]);
  expect(view(s.log.state, "odd").lastRun).toMatchObject({
    status: "failed",
    threadId: null,
    reason: "job odd: the model `no-provider` is not `provider/id`",
  });
});

// spec: DMN-1362
test("a prompt job's new thread takes the workspace's agents.model; a reused one keeps its choice", async () => {
  const s = await setup({ workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url) });
  const workspace = s.k.workspaces.require(s.workspaceId);
  await workspace.eval({
    code: 'ctx.settings({ agents: { model: "openai/job-model", thinkingLevel: "low" } });',
    name: "model",
  });
  const stored = (threadId: string | null | undefined) =>
    s.k.store.db
      .query(
        "SELECT provider, model_id AS modelId, thinking_level AS thinkingLevel FROM thread_models WHERE thread_id = ?",
      )
      .get(threadId ?? "");
  s.declared.apply(s.workspaceId, registry({ daily: job({ prompt: { text: "standup", thread: "reuse" } }) }));
  const first = await s.declared.run(s.workspaceId, "daily", { kind: "user" });
  expect(stored(first.threadId)).toEqual({ provider: "openai", modelId: "job-model", thinkingLevel: "low" });
  await untilLog(s.log, "the first run", (state) => view(state, "daily").lastRun?.id === first.id);
  await workspace.eval({ code: 'ctx.settings({ agents: { model: "openai/later" } });', name: "model" });
  const second = await s.declared.run(s.workspaceId, "daily", { kind: "user" });
  expect(second.threadId).toBe(first.threadId);
  expect(stored(second.threadId)).toEqual({ provider: "openai", modelId: "job-model", thinkingLevel: "low" });
  await untilLog(s.log, "the second run", (state) => view(state, "daily").lastRun?.id === second.id);
});

// spec: DMN-1320
test("a prompt job's tools are its new thread's list; a reused thread with another list makes way", async () => {
  const s = await setup();
  const apply = (tools: string[] | undefined) =>
    s.declared.apply(
      s.workspaceId,
      registry({
        digest: job({ prompt: { text: "sum up", thread: "reuse", ...(tools === undefined ? {} : { tools }) } }),
        typo: job({ prompt: { text: "sum up", thread: "new", tools: ["bsh"] } }),
      }),
    );
  apply([]);
  const first = await s.declared.run(s.workspaceId, "digest", { kind: "user" });
  expect(s.k.threads.require(first.threadId ?? "").row.tools).toEqual([]);
  await untilLog(s.log, "the first run to end", (state) => view(state, "digest").lastRun?.id === first.id);
  const same = await s.declared.run(s.workspaceId, "digest", { kind: "user" });
  expect(same.threadId).toBe(first.threadId);
  await untilLog(s.log, "the second run to end", (state) => view(state, "digest").lastRun?.id === same.id);
  apply(["read"]);
  const other = await s.declared.run(s.workspaceId, "digest", { kind: "user" });
  expect(other.threadId).not.toBe(first.threadId);
  expect(s.k.threads.require(other.threadId ?? "").row.tools).toEqual(["read"]);
  await untilLog(s.log, "the third run to end", (state) => view(state, "digest").lastRun?.id === other.id);

  const before = s.k.threads.list().length;
  await expect(s.declared.run(s.workspaceId, "typo", { kind: "user" })).rejects.toMatchObject({ code: "bad_request" });
  expect(s.k.threads.list()).toHaveLength(before);
  expect(view(s.log.state, "typo").lastRun).toMatchObject({ status: "failed", threadId: null });
  expect(view(s.log.state, "typo").lastRun?.reason).toContain("unknown tool `bsh`");
});

// spec: DMN-1403
test("a prompt job's ephemeral thread goes once its run ended; the run keeps its id", async () => {
  const s = await setup();
  s.declared.apply(
    s.workspaceId,
    registry({ once: job({ prompt: { text: "do it", thread: "new", ephemeral: true } }) }),
  );
  const run = await s.declared.run(s.workspaceId, "once", { kind: "user" });
  expect(s.k.threads.require(run.threadId ?? "").row.ephemeral).toBe(true);
  await untilLog(s.log, "the run to end", (state) => view(state, "once").lastRun?.status === "succeeded");
  await within(
    "the run's thread to go",
    (async () => {
      while (s.k.threads.get(run.threadId ?? "") !== undefined) await Bun.sleep(5);
    })(),
  );
  expect(view(s.log.state, "once").lastRun?.threadId).toBe(run.threadId);
});

// spec: DMN-326
// spec: DMN-992
test("a prompt service whose thread cannot start retries after its backoff and leaves no thread behind", async () => {
  // The fake thread host refuses to start this model.
  const s = await setup({ model: { provider: "fake", id: "fail-init" } });
  s.declared.apply(
    s.workspaceId,
    registry({ watcher: job({ prompt: { text: "watch", thread: "new" }, trigger: "service" }) }),
  );
  await untilLog(s.log, "the first start to fail", (state) => view(state, "watcher").status === "waiting");
  expect(view(s.log.state, "watcher")).toMatchObject({
    nextAt: ORIGIN + BACKOFF_FIRST_MS,
    lastRun: { status: "failed", threadId: null },
  });
  expect(s.declared.runs(s.workspaceId, "watcher", undefined, undefined).runs).toHaveLength(1);
  expect(s.k.threads.list()).toEqual([]);

  s.clock.advance(BACKOFF_FIRST_MS);
  await untilLog(
    s.log,
    "the retry to fail",
    () => s.declared.runs(s.workspaceId, "watcher", undefined, undefined).runs.length === 2,
  );
  await untilLog(s.log, "the next backoff", (state) => view(state, "watcher").status === "waiting");
  expect(view(s.log.state, "watcher").nextAt).toBe(s.clock.now() + 2 * BACKOFF_FIRST_MS);
  expect(s.k.threads.list()).toEqual([]);
});

// spec: DMN-325
test("an overdue schedule caught up at startup is still cancelled when its declaration changes", async () => {
  const { k, workspaceIds } = await jobsDaemon();
  const workspaceId = workspaceIds[0] ?? "";
  // The wall clock, with its pending timers counted.
  const pending = new Set<object>();
  const clock: Clock = {
    now: () => systemClock.now(),
    at(atMs, fire) {
      const timer = {};
      pending.add(timer);
      const cancel = systemClock.at(atMs, () => {
        pending.delete(timer);
        fire();
      });
      return () => {
        pending.delete(timer);
        cancel();
      };
    },
  };
  const store = new RunStore(k.store);
  const engine = new JobEngine((name, state, apply, capacity) => k.topics.log(name, state, apply, capacity));
  const declared = new DeclaredJobs({ k, engine, store, clock });
  k.onStop(() => declared.close());
  // The previous daemon last handled a time ten minutes ago: the next one is overdue at once.
  store.setLastDue(workspaceId, "tick", Date.now() - 10 * 60_000);
  declared.apply(workspaceId, registry({ tick: job({ command: "true", trigger: "schedule", schedule: "* * * * *" }) }));
  const log = declared.log(workspaceId);
  const caughtUp = (state: JobsState) => (view(state, "tick").nextAt ?? 0) > Date.now();
  await untilLog(log, "the overdue time to be handled", caughtUp);
  expect(pending.size).toBe(1);

  declared.apply(workspaceId, registry({ tick: job({ command: "true", trigger: "schedule", schedule: "0 0 * * *" }) }));
  // Only the new schedule's timer is left: the minute one was cancelled.
  expect(pending.size).toBe(1);
  const midnight = new Date();
  midnight.setHours(24, 0, 0, 0);
  expect(view(log.state, "tick").nextAt).toBe(midnight.getTime());
});

// spec: DMN-1268
test("a prompt run is a job span holding its prompt's trace, counted by outcome like command runs", async () => {
  const collector = new Collector();
  try {
    await configureTelemetry(telemetryConfig({ endpoint: collector.endpoint, protocol: "http/json" }), {
      versions: TEST_VERSIONS,
      host: "kernel",
      bridgeConsole: false,
      report: () => {},
    });
    const s = await setup();
    s.declared.apply(
      s.workspaceId,
      registry({
        digest: job({ prompt: { text: "summarize the news", thread: "new" } }),
        odd: job({ prompt: { text: "review", thread: "new", model: "no-provider" } }),
      }),
    );
    const run = await s.declared.run(s.workspaceId, "digest", { kind: "user" });
    await untilLog(s.log, "the prompt run to end", (state) => view(state, "digest").lastRun?.status === "succeeded");
    const odd = await s.declared.run(s.workspaceId, "odd", { kind: "user" }).catch(() => undefined);
    expect(odd).toBeUndefined();
    await shutdownTelemetry();

    const jobs = collector.spans.filter((span) => span.name === "job");
    expect(
      jobs.map((span) => [span.attributes["omfp.job.name"], span.attributes["omfp.job.outcome"], span.status]),
    ).toEqual([
      ["digest", "exited", 0],
      ["odd", "failed", 2],
    ]);
    const digest = jobs.find((span) => span.attributes["omfp.job.id"] === run.id);
    expect(digest?.attributes).toMatchObject({ "omfp.job.kind": "prompt", "omfp.workspace.id": s.workspaceId });
    // The prompt reached the thread's host inside the run's span.
    expect(collector.spans.some((span) => span.name === "thread.prompt" && span.parentSpanId === digest?.spanId)).toBe(
      true,
    );
    const runs = collector.metrics.find((metric) => metric.name === "omfp.job.runs");
    expect(runs?.points).toEqual(
      expect.arrayContaining([{ "omfp.job.outcome": "exited" }, { "omfp.job.outcome": "failed" }]),
    );
  } finally {
    await shutdownTelemetry();
    collector.stop();
  }
});
