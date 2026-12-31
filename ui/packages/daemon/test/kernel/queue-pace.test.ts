// Live queue depth and pacing per thread (DMN-2094, PRT-746): QueueTracker unit tests and kernel publication on
// `thread_upserted` / `threads.list`.

import { afterEach, describe, expect, test } from "bun:test";
import { wireEvent } from "@omfp/core";
import { INDEX_TOPIC } from "@omfp/protocol";
import type { Client } from "../../../client/src/index.ts";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import type { DaemonOptions, Feature } from "../../src/index.ts";
import { isQueueLagging, QUEUE_WINDOW_MS, QueueTracker, sameQueueSummary } from "../../src/kernel/queue-pace.ts";
import { removeDir, type TestDaemon, testDaemon, until, client as wsClient } from "./support.ts";

const running: TestDaemon[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const daemon of running.splice(0)) {
    await daemon.stop();
    removeDir(daemon);
  }
});

describe("QueueTracker", () => {
  // spec: DMN-2094
  test("tracks enqueue vs drain counts, oldest waiting timestamp, and lagging transitions", () => {
    let now = 1_000_000;
    const tracker = new QueueTracker(() => now);
    expect(tracker.summary()).toBeUndefined();

    // A single follow-up is normal, not lagging.
    tracker.observeQueue([], ["first"]);
    expect(tracker.summary()).toEqual({
      steering: 0,
      followUp: 1,
      enqueued: 1,
      processed: 0,
      oldestAt: 1_000_000,
      since: 1_000_000,
      lagging: false,
    });

    // A second quick follow-up before any drain is still not lagging.
    now += 10_000;
    tracker.observeQueue([], ["first", "second"]);
    expect(tracker.summary()).toEqual({
      steering: 0,
      followUp: 2,
      enqueued: 2,
      processed: 0,
      oldestAt: 1_000_000,
      since: 1_000_000,
      lagging: false,
    });

    // A third piled-up message with zero drains marks the thread lagging.
    now += 10_000;
    tracker.observeQueue([], ["first", "second", "third"]);
    expect(tracker.summary()).toEqual({
      steering: 0,
      followUp: 3,
      enqueued: 3,
      processed: 0,
      oldestAt: 1_000_000,
      since: 1_000_000,
      lagging: true,
    });

    // Draining "first" moves oldestAt to "second" (1_010_000) while 3 in > 1 out at depth 2 stays lagging.
    now += 10_000;
    tracker.observeQueue([], ["second", "third"]);
    expect(tracker.summary()).toEqual({
      steering: 0,
      followUp: 2,
      enqueued: 3,
      processed: 1,
      oldestAt: 1_010_000,
      since: 1_000_000,
      lagging: true,
    });

    // Draining down to 1 clears lagging.
    now += 10_000;
    tracker.observeQueue([], ["third"]);
    expect(tracker.summary()).toEqual({
      steering: 0,
      followUp: 1,
      enqueued: 3,
      processed: 2,
      oldestAt: 1_020_000,
      since: 1_000_000,
      lagging: false,
    });

    // Emptying the queue omits the summary altogether.
    now += 10_000;
    tracker.observeQueue([], []);
    expect(tracker.summary()).toBeUndefined();
  });

  // spec: DMN-2094
  test("excludes queue edits (including Pi clear-and-requeue churn) and aborts from enqueue/drain counts", () => {
    let now = 2_000_000;
    const tracker = new QueueTracker(() => now);
    tracker.observeQueue([], ["a"]);
    now += 5_000;
    tracker.observeQueue([], ["a", "b"]);
    now += 5_000;
    tracker.observeQueue([], ["a", "b", "c"]);

    // Promote "c" via Pi's clear-and-requeue sequence: summary never flickers and counts do not jump.
    now += 1_000;
    const endPromote = tracker.beginEdit();
    tracker.observeQueue([], []);
    expect(tracker.summary()?.followUp).toBe(3);
    tracker.observeQueue(["c"], ["a", "b"]);
    endPromote(false);
    expect(tracker.summary()).toEqual({
      steering: 1,
      followUp: 2,
      enqueued: 3,
      processed: 0,
      oldestAt: 2_000_000,
      since: 2_000_000,
      lagging: true,
    });

    // Remove the oldest item "a": oldestAt advances to "b" (2_005_000) without counting as a processed drain.
    now += 1_000;
    const endRemove = tracker.beginEdit();
    tracker.observeQueue([], []);
    tracker.observeQueue(["c"], ["b"]);
    endRemove(true);
    expect(tracker.summary()).toEqual({
      steering: 1,
      followUp: 1,
      enqueued: 3,
      processed: 0,
      oldestAt: 2_005_000,
      since: 2_000_000,
      lagging: false,
    });

    // A concurrent real enqueue during a failed remove is still counted accurately.
    now += 1_000;
    const endFailed = tracker.beginEdit();
    tracker.observeQueue(["c"], ["b", "d"]);
    endFailed(false);
    expect(tracker.summary()).toEqual({
      steering: 1,
      followUp: 2,
      enqueued: 4,
      processed: 0,
      oldestAt: 2_005_000,
      since: 2_000_000,
      lagging: true,
    });

    // Abort clears the queue without recording withdrawn items as processed drains.
    now += 1_000;
    const endStop = tracker.beginStop();
    tracker.observeQueue([], []);
    endStop();
    expect(tracker.summary()).toBeUndefined();

    // Next fresh enqueue sees 0 processed from the abort.
    now += 1_000;
    tracker.observeQueue([], ["fresh"]);
    expect(tracker.summary()?.processed).toBe(0);
  });

  // spec: DMN-2094
  test("rolling window expires old arrivals while stalled 3+ queues stay lagging and draining bursts recover", () => {
    let now = 5_000_000;
    const tracker = new QueueTracker(() => now);
    tracker.observeQueue([], ["m1", "m2", "m3", "m4"]);
    expect(tracker.summary()?.lagging).toBe(true);

    // Past the 5-minute window with zero drains: depth >= 3 and processed === 0 stays lagging.
    now += QUEUE_WINDOW_MS + 10_000;
    expect(tracker.summary()).toEqual({
      steering: 0,
      followUp: 4,
      enqueued: 0,
      processed: 0,
      oldestAt: 5_000_000,
      since: 5_000_000,
      lagging: true,
    });

    // Once drains start with no new arrivals, the thread is catching up and lagging clears.
    now += 5_000;
    tracker.observeQueue([], ["m2", "m3", "m4"]);
    expect(tracker.summary()).toEqual({
      steering: 0,
      followUp: 3,
      enqueued: 0,
      processed: 1,
      oldestAt: 5_000_000,
      since: 5_000_000,
      lagging: false,
    });

    tracker.clear();
    expect(tracker.summary()).toBeUndefined();
    expect(isQueueLagging(0, 5, 0)).toBe(false);
    expect(sameQueueSummary(undefined, undefined)).toBe(true);
  });
});

describe("kernel ThreadSummary.queue publication", () => {
  // spec: DMN-2094, PRT-746
  test("publishes queue pacing via thread_upserted and threads.list and clears it when empty or stopped", async () => {
    const clock = new ManualClock(10_000_000);
    let pushQueue: ((threadId: string, steering: string[], followUp: string[]) => void) | undefined;
    let pushProcess: ((threadId: string, state: "running" | "stopped") => void) | undefined;

    const driver: Feature = {
      install(k) {
        pushQueue = (threadId, steering, followUp) => {
          k.threads.require(threadId).push(wireEvent({ type: "queue_update", steering, followUp }));
        };
        pushProcess = (threadId, state) => {
          k.threads.require(threadId).push({ kind: "process", state: { state } });
        };
      },
    };

    const daemon = await testDaemon({
      clock,
      features: [driver],
    } satisfies Partial<DaemonOptions>);
    running.push(daemon);

    const user = wsClient(daemon.daemon);
    clients.push(user);
    user.subscribe(INDEX_TOPIC);
    const [workspace] = (await user.call("workspaces.list", {})).workspaces;
    if (workspace === undefined) throw new Error("no workspace");
    const created = await user.call("threads.create", { workspace: { id: workspace.id }, title: "slow-chat" });
    expect(created.queue).toBeUndefined();

    pushProcess?.(created.id, "running");
    pushQueue?.(created.id, [], ["one"]);
    await until(user, "first queued item", (m) => m.index.threads.get(created.id)?.queue?.followUp === 1);
    expect(user.model.index.threads.get(created.id)?.queue).toEqual({
      steering: 0,
      followUp: 1,
      enqueued: 1,
      processed: 0,
      oldestAt: 10_000_000,
      since: 10_000_000,
      lagging: false,
    });

    clock.advance(15_000);
    pushQueue?.(created.id, ["urgent"], ["one", "two"]);
    await until(user, "lagging backlog", (m) => m.index.threads.get(created.id)?.queue?.lagging === true);
    const listed = (await user.call("threads.list", {})).threads.find((t) => t.id === created.id);
    expect(listed?.queue).toEqual({
      steering: 1,
      followUp: 2,
      enqueued: 3,
      processed: 0,
      oldestAt: 10_000_000,
      since: 10_000_000,
      lagging: true,
    });

    // Process stopping clears the queue summary.
    pushProcess?.(created.id, "stopped");
    await until(user, "cleared on stop", (m) => m.index.threads.get(created.id)?.queue === undefined);
    const afterStop = (await user.call("threads.list", {})).threads.find((t) => t.id === created.id);
    expect(afterStop?.queue).toBeUndefined();
  });
});
