/**
 * Helpers of the jobs tests: a test daemon (fake hosts unless overridden) whose `KernelContext` the test holds, a
 * declared-jobs runtime of its own on a {@link ManualClock}, job definitions with their defaults, and waits on an
 * event log or a client's model that resolve on the awaited state, failing after a guard timeout instead of sleeping.
 */

import type { JobDefinition } from "@omfp/protocol";
import { type Client, systemTimer } from "../../../client/src/index.ts";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import { DeclaredJobs } from "../../src/features/jobs/declared.ts";
import { JobEngine } from "../../src/features/jobs/engine.ts";
import { RunStore } from "../../src/features/jobs/store.ts";
import type { DaemonOptions, KernelContext } from "../../src/index.ts";
import type { EventLog } from "../../src/kernel/event-log.ts";
import { removeDir, type TestDaemon, testDaemon, within } from "../kernel/support.ts";

/** 2026-11-16 08:00 local time, the manual clock's start in every test. */
export const ORIGIN = new Date(2026, 10, 16, 8, 0).getTime();

/**
 * The guard of a wait that involves real hosts (a cold Worker importing pi or loading `init.ts`, a crashed host
 * restarting): far beyond what they take on a loaded single core, it only stops a hung daemon. The wait itself is
 * event-driven.
 */
export const HOST_WAIT_MS = 15_000;

/** Host deadlines for daemons with real hosts: a cold host's `init` on a loaded single core takes seconds. */
export const REAL_HOST_TIMING = { deadlineMs: 15_000, heartbeatMs: 1_000, maxRestarts: 3, restartWindowMs: 60_000 };

/** Waits until `check` holds for the client's model, rechecked at every model change; fails after {@link HOST_WAIT_MS}. */
export async function untilHosted(
  client: Client,
  what: string,
  check: (model: Client["model"]) => boolean,
): Promise<void> {
  const changes = client.changes();
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const cancel = systemTimer.schedule(HOST_WAIT_MS, () =>
    reject(
      new Error(
        `Timed out waiting for ${what} after ${HOST_WAIT_MS} ms. The client was ${client.model.connection.kind}.`,
      ),
    ),
  );
  const holds = async () => {
    while (!check(client.model)) await changes.next();
  };
  try {
    await Promise.race([holds(), timeout]);
  } finally {
    cancel();
  }
}

/** A test daemon with its kernel context. */
export interface JobsDaemon {
  test: TestDaemon;
  k: KernelContext;
  /** The workspace ids, `alpha` first. */
  workspaceIds: string[];
}

const running: TestDaemon[] = [];

/** Starts a test daemon and captures its `KernelContext`. */
export async function jobsDaemon(overrides: Partial<DaemonOptions> = {}): Promise<JobsDaemon> {
  let captured: KernelContext | undefined;
  const capture = (k: KernelContext) => {
    captured = k;
  };
  const test = await testDaemon({ ...overrides, features: [{ install: capture }] });
  running.push(test);
  if (captured === undefined) throw new Error("the probe feature was not installed");
  const k = captured;
  return { test, k, workspaceIds: k.workspaces.list().map((workspace) => workspace.id) };
}

/** Stops and removes every daemon {@link jobsDaemon} started. */
export async function stopDaemons(): Promise<void> {
  for (const test of running.splice(0)) {
    await test.stop();
    removeDir(test);
  }
}

/** A declared-jobs runtime of the test on `clock`, beside the daemon's own (which has no jobs to run). */
export function declaredOn(k: KernelContext, clock: ManualClock): { declared: DeclaredJobs; engine: JobEngine } {
  const engine = new JobEngine(
    (name, state, apply, capacity) => k.topics.log(name, state, apply, capacity),
    () => clock.now(),
  );
  const declared = new DeclaredJobs({ k, engine, store: new RunStore(k.store), clock });
  k.onStop(() => declared.close());
  return { declared, engine };
}

/** A job definition with the defaults `ctx.jobs.define` fills in. */
export function job(fields: Partial<JobDefinition>): JobDefinition {
  return {
    command: null,
    cwd: null,
    description: null,
    enabled: true,
    missed: "skip",
    prompt: null,
    restart: "on-failure",
    schedule: null,
    trigger: "manual",
    ...fields,
  };
}

/** Waits until `check` holds for the state of `log`, checked now and after every event. */
export async function untilLog<E, S>(log: EventLog<E, S>, what: string, check: (state: S) => boolean): Promise<void> {
  if (check(log.state)) return;
  let wake = () => {};
  const subscription = log.subscribe(undefined, () => wake());
  const holds = async () => {
    while (!check(log.state)) {
      const { promise, resolve } = Promise.withResolvers<void>();
      wake = resolve;
      await promise;
    }
  };
  try {
    await within(what, holds(), () => JSON.stringify(log.state));
  } finally {
    subscription.close();
  }
}

export { ManualClock };
