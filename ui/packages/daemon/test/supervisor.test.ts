// The hosts are real workers, so deadlines and heartbeats run on the real clock (fake timers do not reach a worker);
// the tests await the supervisor's own hooks rather than sleeping.

import { afterEach, expect, test } from "bun:test";
import { context, trace } from "@opentelemetry/api";
import { DEADLINE, RpcFailure } from "../src/rpc.ts";
import { HOST_RESTARTED, Host, type HostExit, type HostSpec } from "../src/supervisor.ts";
import { telemetryConfig } from "../src/telemetry/config.ts";
import { TelemetryHub } from "../src/telemetry/hosts.ts";
import { activeHosts } from "../src/telemetry/signals.ts";
import { Collector, TEST_VERSIONS } from "./telemetry/collector.ts";

const hosts: Host[] = [];

afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
});

function spec(overrides: Partial<HostSpec> = {}): HostSpec {
  return {
    name: "test-host",
    entry: new URL("./fixtures/loop-host.ts", import.meta.url),
    init: { tag: "t" },
    deadlineMs: 300,
    heartbeatMs: 100,
    maxRestarts: 3,
    restartWindowMs: 60_000,
    ...overrides,
  };
}

/** A queue of the values a hook produced, awaited one by one. */
class Signals<T> {
  private readonly values: T[] = [];
  private readonly waiters: ((value: T) => void)[] = [];

  push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(value);
    else this.values.push(value);
  }

  next(): Promise<T> {
    const value = this.values.shift();
    if (value !== undefined) return Promise.resolve(value);
    const { promise, resolve } = Promise.withResolvers<T>();
    this.waiters.push(resolve);
    return promise;
  }
}

interface Exit {
  exit: HostExit;
  willRestart: boolean;
}

function supervised(overrides: Partial<HostSpec> = {}): { host: Host; starts: Signals<unknown>; exits: Signals<Exit> } {
  const starts = new Signals<unknown>();
  const exits = new Signals<Exit>();
  const host = new Host(spec(overrides), {
    attach: () => {},
    started: (value) => starts.push(value),
    exited: (exit, willRestart) => exits.push({ exit, willRestart }),
  });
  hosts.push(host);
  return { host, starts, exits };
}

async function rejection(promise: Promise<unknown>): Promise<RpcFailure> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RpcFailure) return error;
    throw error;
  }
  throw new Error("expected a rejection");
}

test("a handler that returns nothing answers its call", async () => {
  const { host } = supervised();
  await host.start();
  expect(await host.call("nothing", null)).toBeUndefined();
});

test("a host answers calls once its init answered", async () => {
  const { host, starts } = supervised();
  await host.start();
  expect(host.state).toBe("running");
  expect(await starts.next()).toEqual({ tag: "t", started: 1 });
  expect(await host.call("echo", { hi: 1 })).toEqual({ hi: 1 });
});

// spec: DMN-1274
test("a host sees the kernel's environment as it is when the host starts, and keeps its own changes", async () => {
  const name = "OMFP_SUPERVISOR_TEST_ENV";
  process.env[name] = "set by the kernel";
  try {
    const { host, starts } = supervised();
    await host.start();
    await starts.next();
    expect(await host.call("env", name)).toBe("set by the kernel");
    await host.call("setEnv", [name, "set by the host"]);
    expect(process.env[name]).toBe("set by the kernel");
  } finally {
    delete process.env[name];
  }
});

test("a call stuck in a synchronous loop fails at its deadline and the host comes back", async () => {
  const { host, starts, exits } = supervised();
  await host.start();
  await starts.next();
  expect((await rejection(host.call("spin", null, 200))).code).toBe(DEADLINE);
  expect((await exits.next()).exit.reason).toBe("deadline");
  expect(await starts.next()).toEqual({ tag: "t", started: 1 });
  expect(await host.call("echo", "after")).toBe("after");
});

test("a slow call that yields fails at its deadline and leaves the host running", async () => {
  const { host, starts, exits } = supervised();
  await host.start();
  await starts.next();
  expect((await rejection(host.call("sleep", 400, 100))).code).toBe(DEADLINE);
  // Several heartbeats (100 ms) pass while the host sleeps again; none of them misses, so nothing exits.
  expect(await host.call("sleep", 500, 2000)).toBe("slept");
  expect(await Promise.race([exits.next(), Bun.sleep(0).then(() => "no exit")])).toBe("no exit");
  expect(host.state).toBe("running");
});

test("a loop started after an await is caught by the heartbeat", async () => {
  const { host, starts, exits } = supervised();
  await host.start();
  await starts.next();
  expect(await host.call("spinLater", null)).toBe("spinning soon");
  const exit = await exits.next();
  expect(exit.exit.reason).toBe("deadline");
  expect(exit.exit.message).toContain("heartbeat");
  await starts.next();
  expect(await host.call("echo", 2)).toBe(2);
});

test("an error thrown at the host's top level restarts it", async () => {
  const { host, starts, exits } = supervised();
  await host.start();
  await starts.next();
  await host.call("throwTop", null);
  expect((await exits.next()).exit.reason).toBe("error");
  await starts.next();
  expect(await host.call("echo", 3)).toBe(3);
});

// spec: DMN-1719, DMN-1725
test.each(["stop", "call", "stop then call", "call then stop"] as const)(
  "the owner can %s from the exit hook",
  async (action) => {
    const starts: number[] = [];
    const restarts: boolean[] = [];
    const response = Promise.withResolvers<unknown>();
    const result = Promise.allSettled([response.promise]);
    const host = new Host(spec({ deadlineMs: 5_000, now: () => 0 }), {
      attach: () => {},
      started: (_, attempts) => starts.push(attempts),
      exited: (_, restarting) => {
        restarts.push(restarting);
        if (action === "stop" || action === "stop then call") void host.stop();
        response.resolve(action === "stop" ? host.state : host.call("echo", action));
        if (action === "call then stop") void host.stop();
      },
    });
    hosts.push(host);
    await host.start();
    expect((await rejection(host.call("die", null))).code).toBe(HOST_RESTARTED);
    if (action === "call then stop") {
      expect(await result).toMatchObject([{ status: "rejected", reason: { code: HOST_RESTARTED } }]);
    } else {
      expect(await result).toEqual([{ status: "fulfilled", value: action === "stop" ? "stopped" : action }]);
    }
    expect(restarts).toEqual([true]);
    if (action === "stop" || action === "call then stop") {
      expect(host.state).toBe("stopped");
      expect(starts).toEqual([0]);
    }
    expect(await host.call("echo", "after the hook")).toBe("after the hook");
    expect(starts).toEqual([0, action === "call" ? 1 : 0]);
  },
);

// spec: PRT-639
test("a call whose host never started was not sent: it fails without an unknown effect, unlike one in flight", async () => {
  // The host's `init` is sent and never answered: the failure of that call is not the failure of the one waiting.
  const { host } = supervised({ entry: new URL("./fixtures/silent-host.ts", import.meta.url), maxRestarts: 0 });
  const unsent = await rejection(host.call("echo", "waiting for the start"));
  expect([unsent.code, unsent.details]).toEqual([DEADLINE, undefined]);
  expect(host.state).toBe("failed");
  const { host: running } = supervised({ maxRestarts: 0, deadlineMs: 5_000 });
  await running.start();
  expect((await rejection(running.call("die", null))).details).toEqual({ effect: "unknown" });
});

test("calls in flight fail with host_restarted when another call restarts the host", async () => {
  const { host } = supervised();
  await host.start();
  const stuck = host.call("spin", null, 150);
  const waiting = host.call("echo", "never", 5000);
  expect((await rejection(stuck)).code).toBe(DEADLINE);
  expect((await rejection(waiting)).code).toBe(HOST_RESTARTED);
});

// spec: DMN-1717
test("a message of a host the kernel cannot handle fails that host with the reason, and the kernel goes on", async () => {
  const starts = new Signals<unknown>();
  const exits = new Signals<Exit>();
  const host = new Host(spec({ maxRestarts: 10 }), {
    attach: (endpoint) =>
      endpoint.onNotice("declared", () => {
        throw new Error("no list of methods");
      }),
    started: (value) => starts.push(value),
    exited: (exit, willRestart) => exits.push({ exit, willRestart }),
  });
  hosts.push(host);
  await host.start();
  await starts.next();
  // A notice whose handler throws, a frame that lacks something, then messages that are no frame at all: each ends the
  // host that sent it and nothing else.
  for (const [message, reason] of [
    [{ rpc: "notice", name: "declared", payload: {} }, "no list of methods"],
    [{ rpc: "result", id: 1, ok: false }, 'malformed "result" frame'],
    [{ rpc: "result", id: 1, ok: true }, 'malformed "result" frame'],
    [null, "no frame of the host protocol"],
    ["ready", "no frame of the host protocol"],
    [{}, "no frame of the host protocol"],
  ] as const) {
    // The call that made the host post it was still in flight: it ends with its host.
    expect((await rejection(host.call("post", message))).code).toBe(HOST_RESTARTED);
    const { exit, willRestart } = await exits.next();
    expect([exit.reason, willRestart]).toEqual(["error", true]);
    expect(exit.message).toContain(reason);
    await starts.next();
    expect(await host.call("echo", "after")).toBe("after");
  }
});

test("a host that keeps failing is left failed", async () => {
  const { host, starts, exits } = supervised({ maxRestarts: 1 });
  await host.start();
  await starts.next();
  await rejection(host.call("spin", null, 100));
  expect((await exits.next()).willRestart).toBe(true);
  await starts.next();
  await rejection(host.call("spin", null, 100));
  expect((await exits.next()).willRestart).toBe(false);
  expect(host.state).toBe("failed");
});

// spec: DMN-1719
test("a host left failed is refused to calls, with why, until its restarts' window has room again", async () => {
  let now = 0;
  const { host, starts, exits } = supervised({ maxRestarts: 1, restartWindowMs: 1_000, now: () => now });
  await host.start();
  await starts.next();
  for (const willRestart of [true, false]) {
    await rejection(host.call("die", null));
    expect((await exits.next()).willRestart).toBe(willRestart);
    if (willRestart) await starts.next();
  }
  expect(host.state).toBe("failed");
  // Calls and starts within the window start nothing: they are told the host keeps failing, and why it last did.
  for (const refused of [host.call("echo", 1), host.start(), host.call("echo", 2)]) {
    const failure = await rejection(refused);
    expect([failure.code, host.state]).toEqual([HOST_RESTARTED, "failed"]);
    expect(failure.message).toBe("test-host keeps failing and is not started again yet: test-host exited");
  }
  now = 1_000;
  expect(await host.call("echo", "after the window")).toBe("after the window");
  expect(await starts.next()).toEqual({ tag: "t", started: 1 });
  // That start was the one restart the new window allows: a failure now leaves the host failed.
  await rejection(host.call("die", null));
  expect((await exits.next()).willRestart).toBe(false);
  expect((await rejection(host.call("echo", 3))).message).toContain("keeps failing");
  // Its owner's own request starts it all the same, and spends nothing: the restart of the next window is left.
  host.retry();
  expect(await host.call("echo", "asked by its owner")).toBe("asked by its owner");
  await starts.next();
  now = 2_000;
  await rejection(host.call("die", null));
  expect((await exits.next()).willRestart).toBe(true);
  await starts.next();
});

/** Uniform integers from a seed (mulberry32), so that a failing history can be run again. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return (((mixed ^ (mixed >>> 14)) >>> 0) % below) | 0;
  };
}

// spec: DMN-1719, TST-133
test("generated histories of crashes, calls, stops and passing time keep the host to its restart budget", async () => {
  const MAX = 2;
  const WINDOW = 1_000;
  for (let seed = 0; seed < 12; seed++) {
    const pick = random(seed);
    let now = 0;
    let started = 0;
    const starts = new Signals<unknown>();
    const exits = new Signals<Exit>();
    // No history is about a slow host: on a busy machine a worker may well take longer than the other tests' 300 ms.
    const patient = { deadlineMs: 20_000, heartbeatMs: 20_000 };
    const host = new Host(spec({ ...patient, maxRestarts: MAX, restartWindowMs: WINDOW, now: () => now }), {
      attach: () => {},
      started: (value) => {
        started++;
        starts.push(value);
      },
      exited: (exit, willRestart) => exits.push({ exit, willRestart }),
    });
    hosts.push(host);
    // The model: when the host was restarted within the window (by the supervisor, or by a use of it once failed), and
    // where it is in its life. Nothing else decides.
    let restarts: number[] = [];
    let state: Host["state"] = "stopped";
    let spawned = 0;
    let awaited = 0;
    const history: string[] = [];
    const room = () => {
      restarts = restarts.filter((at) => now - at < WINDOW);
      return restarts.length < MAX;
    };
    for (let step = 0; step < 14; step++) {
      const command = (["call", "crash", "pass", "stop"] as const)[pick(4)] ?? "call";
      history.push(command);
      const said = `seed ${seed}, after: ${history.join(" ")}`;
      if (command === "pass") {
        now += 400;
      } else if (command === "stop") {
        await host.stop();
        state = "stopped";
      } else if (state === "failed" && !room()) {
        // Refused: no worker is spawned for it.
        expect((await rejection(host.call("echo", step))).message, said).toContain("keeps failing");
      } else {
        if (state !== "running") spawned++;
        // A start of a failed host is a restart like the supervisor's own; one of a stopped host is not.
        if (state === "failed") restarts.push(now);
        state = "running";
        if (command === "call") {
          expect(await host.call("echo", step), said).toBe(step);
        } else {
          await rejection(host.call("die", null));
          const restarted = room();
          expect((await exits.next()).willRestart, said).toBe(restarted);
          if (restarted) {
            restarts.push(now);
            spawned++;
          } else {
            state = "failed";
          }
        }
      }
      // Every worker the model expects started, and by now no other did.
      for (; awaited < spawned; awaited++) await starts.next();
      expect([host.state, started], said).toEqual([state, spawned]);
    }
    await host.stop();
    expect(started, `seed ${seed}, at its end: ${history.join(" ")}`).toBe(spawned);
  }
}, 60_000);

test("a start after a stop during the previous start spawns a new host", async () => {
  const { host, starts } = supervised();
  const first = host.start();
  host.stop();
  await first.catch(() => {});
  await host.start();
  expect(host.state).toBe("running");
  expect(await starts.next()).toEqual({ tag: "t", started: 1 });
  expect(await host.call("echo", "fresh")).toBe("fresh");
});

test("a host that awaits at its top level after listening still gets its init", async () => {
  const { host, starts } = supervised({ entry: new URL("./fixtures/slow-start-host.ts", import.meta.url) });
  await host.start();
  expect(await starts.next()).toEqual({ tag: "t", started: 1 });
  expect(await host.call("echo", "late")).toBe("late");
});

test("a stopped host drains before its worker goes; nothing it sends meanwhile reaches the kernel", async () => {
  const late: unknown[] = [];
  const host = new Host(spec({ deadlineMs: 5_000 }), {
    attach: (endpoint) => endpoint.onNotice("late", (payload) => late.push(payload)),
  });
  hosts.push(host);
  await host.start();
  await host.call("drainSlowly", 200);
  const stopping = performance.now();
  const stopped = host.stop();
  expect(host.state).toBe("stopped");
  await stopped;
  const took = performance.now() - stopping;
  // Its drain ran to the end, and its answer ended the wait well before the deadline.
  expect(took).toBeGreaterThanOrEqual(190);
  expect(took).toBeLessThan(2_500);
  expect(late).toEqual([]);
});

// spec: DMN-1710
test("a draining host's calls to the kernel, waiting or new, fail at once instead of holding the drain", async () => {
  // The kernel never answers: the host's first call is still waiting when its drain starts.
  const host = new Host(spec({ deadlineMs: 5_000 }), {
    attach: (endpoint) => endpoint.handle("test.never", () => new Promise(() => {})),
  });
  hosts.push(host);
  await host.start();
  await host.call("drainAsksKernel", null);
  const stopping = performance.now();
  await host.stop();
  // Its drain ended on its own, well before the 5 s deadline would have ended it.
  expect(performance.now() - stopping).toBeLessThan(2_500);
});

test("a host started again while its previous worker drains starts once that worker is gone", async () => {
  const host = new Host(spec({ deadlineMs: 5_000 }), { attach: () => {} });
  hosts.push(host);
  await host.start();
  await host.call("drainSlowly", 300);
  let drained = false;
  const stopped = host.stop().then(() => {
    drained = true;
  });
  await host.start();
  // The new worker answered its init only after the old one went.
  expect(drained).toBe(true);
  expect(host.state).toBe("running");
  await stopped;
});

test("a start a stop cancels while the previous worker drains fails, and so does the call waiting for it", async () => {
  let started = 0;
  const host = new Host(spec({ deadlineMs: 5_000 }), { attach: () => {}, started: () => started++ });
  hosts.push(host);
  await host.start();
  await host.call("drainSlowly", 300);
  const drained = host.stop();
  const starting = host.start();
  // A prompt sent meanwhile waits for that start.
  const calling = host.call("echo", "late");
  await host.stop();
  expect((await rejection(starting)).code).toBe(HOST_RESTARTED);
  expect((await rejection(calling)).code).toBe(HOST_RESTARTED);
  // The cancelled start ran after the drain ended: no worker started for it.
  await drained;
  expect(host.state).toBe("stopped");
  expect(started).toBe(1);
  await host.start();
  expect(started).toBe(2);
});

// spec: DMN-1264
test("with telemetry, a host's start, failure, restart and stop are spans, and it exports before it goes", async () => {
  const collector = new Collector();
  const hub = new TelemetryHub(TEST_VERSIONS, () => {});
  try {
    await hub.set(telemetryConfig({ endpoint: collector.endpoint, protocol: "http/json" }));
    const { host, starts, exits } = supervised({ name: "thread/lifecycle", heartbeatMs: 500, telemetry: hub });
    const before = activeHosts.get("thread") ?? 0;
    // A first start belongs to the trace of whatever started it.
    const outer = trace.getTracer("test").startSpan("outer");
    await context.with(trace.setSpan(context.active(), outer), () => host.start());
    outer.end();
    await starts.next();
    expect(activeHosts.get("thread")).toBe(before + 1);
    expect(await host.call("throwTop", null)).toBe("throwing soon");
    expect((await exits.next()).willRestart).toBe(true);
    await starts.next();
    expect(activeHosts.get("thread")).toBe(before + 1);
    host.stop();
    expect(activeHosts.get("thread")).toBe(before);
    // Stopped twice: the second stop has no worker left to export; a host never started is no span either.
    host.stop();
    supervised({ name: "thread/never", telemetry: hub }).host.stop();
    await hub.flushHosts();
    await hub.shutdown();

    expect(collector.spans.filter((span) => span.attributes["omfp.host"] === "thread/never")).toEqual([]);

    const ours = collector.spans.filter((span) => span.attributes["omfp.host"] === "thread/lifecycle");
    const [first, second] = ours.filter((span) => span.name === "host.start");
    const exit = ours.find((span) => span.name === "host.exit");
    expect(first?.attributes).toMatchObject({ "omfp.host.kind": "thread", "omfp.host.restart": false });
    expect(first?.links).toEqual([]);
    expect(first?.parentSpanId).toBe(outer.spanContext().spanId);
    expect(exit?.attributes).toMatchObject({ "omfp.host.exit_reason": "error", "omfp.host.will_restart": true });
    expect(exit?.status).toBe(2);
    expect(second?.attributes["omfp.host.restart"]).toBe(true);
    expect(second?.links).toEqual([{ traceId: exit?.traceId ?? "", spanId: exit?.spanId ?? "" }]);
    expect(second?.traceId).not.toBe(exit?.traceId);
    expect(ours.filter((span) => span.name === "host.stop").length).toBe(1);
    // The restarted worker got the configuration before its `init`, and exported its spans before it was terminated;
    // what the crashed one still held went with it.
    const inWorker = collector.spans.filter((span) => span.resource["omfp.host"] === "thread/lifecycle");
    expect(inWorker.filter((span) => span.name === "init" && span.kind === 2).length).toBe(1);
    const active = collector.metrics.filter((metric) => metric.name === "omfp.hosts.active");
    expect(active.flatMap((metric) => metric.points)).toContainEqual({ "omfp.host.kind": "thread" });
    expect(collector.metrics.find((metric) => metric.name === "omfp.errors")?.points).toContainEqual({
      "omfp.error.kind": "host",
      "error.type": "error",
    });
  } finally {
    await hub.shutdown();
    collector.stop();
  }
});

// spec: DMN-1264
test("without telemetry a stopped host goes at once and nothing waits for it", async () => {
  const hub = new TelemetryHub(TEST_VERSIONS, () => {});
  const { host, starts } = supervised({ telemetry: hub });
  await host.start();
  await starts.next();
  host.stop();
  await hub.flushHosts();
  expect(host.state).toBe("stopped");
  await expect(host.call("echo", 1)).resolves.toBe(1);
});

// spec: DMN-1264
test("with telemetry, a stopped host drains, then exports what it holds, before its worker goes", async () => {
  const collector = new Collector();
  const hub = new TelemetryHub(TEST_VERSIONS, () => {});
  try {
    await hub.set(telemetryConfig({ endpoint: collector.endpoint, protocol: "http/json", signals: ["traces"] }));
    const late: unknown[] = [];
    const host = new Host(spec({ name: "thread/drain", deadlineMs: 5_000, telemetry: hub }), {
      attach: (endpoint) => endpoint.onNotice("late", (payload) => late.push(payload)),
    });
    hosts.push(host);
    await host.start();
    await host.call("drainSlowly", 200);
    const stopping = performance.now();
    await host.stop();
    // The drain ran to its end first; the export followed it, still before the worker went.
    expect(performance.now() - stopping).toBeGreaterThanOrEqual(190);
    expect(late).toEqual([]);
    await hub.flushHosts();
    await hub.shutdown();
    const inWorker = collector.spans.filter((span) => span.resource["omfp.host"] === "thread/drain");
    expect(inWorker.map((span) => span.name).sort()).toEqual(["drainSlowly", "init"]);
  } finally {
    await hub.shutdown();
    collector.stop();
  }
});
