/**
 * Supervised hosts (#396): each host is a Bun `Worker` the kernel talks to through an `Endpoint`. The kernel pings
 * every host on a heartbeat and gives every call a deadline. A call past its deadline is followed at once by a ping:
 * when the host answers it, only that call fails, so a slow operation (a model request) does not take the host's other
 * work with it. A host that misses that ping or the heartbeat (its event loop is stuck), throws at its top level or
 * exits is terminated and started again with the same init data, so it rebuilds itself (a thread host resumes its
 * session file, a workspace host runs `init.ts` again). Calls in flight fail with `host_restarted`. A host that keeps
 * failing (`maxRestarts` within `restartWindowMs`) stays `failed`: its calls and starts are refused with why until the
 * window has room again, so that using it never spends more starts than its budget (DMN-1719). The owner can join
 * or cancel a restart from the exit hook, before it spends a restart (DMN-1725).
 *
 * A Bun worker's `process.env` is the process's environment as the OS started it, without what the kernel set since
 * (DMN-1274): each worker gets a copy of the kernel's `process.env` as it is at the worker's start, so pi in every host
 * reads the daemon's `PI_CODING_AGENT_DIR` and `PI_OFFLINE`; what a worker sets stays its own. The optional thread
 * standby (DMN-1447, DMN-1448) loads the worker module only; a `Host` takes it if ready and its environment still
 * matches. Init data, telemetry, restart policy and the RPC endpoint belong only to the bound host.
 *
 * Telemetry (DMN-1264): each start is a `host.start` span (a restart's is a new trace linked to the `host.exit` span
 * of the failure that caused it, whose status is the error), a stop a `host.stop` span; `omfp.hosts.active` counts the
 * running hosts by kind and `omfp.errors` the failures. A host gets the kernel's telemetry configuration
 * (`spec.telemetry`) once it listens, before its `init`, and exports what it holds as the last step of its drain.
 */

import { isObject } from "@omfp/core";
import { context, type Link, ROOT_CONTEXT, type Span, trace } from "@opentelemetry/api";
import type { HostStandby } from "./host-standby.ts";
import { CLOSED, DEADLINE, Endpoint, RpcFailure } from "./rpc.ts";
import { serveTelemetry, type TelemetryHub } from "./telemetry/hosts.ts";
import { flushTelemetry } from "./telemetry/sdk.ts";
import { activeHosts, countError, endSpan, failureOf, tracer } from "./telemetry/signals.ts";

/** A copy of the kernel's `process.env` as it is now, for a worker (DMN-1274). */
export function kernelEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value;
  return env;
}

/** What the kernel needs to start a host and keep it alive. */
export interface HostSpec {
  /** For messages and logs, e.g. `thread/01J…`. */
  name: string;
  /** The worker's module. */
  entry: URL | string;
  /**
   * Sent to the host's `init` handler at every start; a function is called at every start for it (data read when the
   * host starts, e.g. a thread's settings).
   */
  init: unknown | (() => unknown);
  /** Deadline of calls without their own, and of the heartbeat (ms). */
  deadlineMs: number;
  /**
   * How long a stopped host may drain (ms), `deadlineMs` if unset: a thread host's drain waits for an OAuth refresh in
   * progress, which pi-ai lets run 15 s (DMN-1710).
   */
  drainMs?: number;
  /** Interval between two pings (ms). */
  heartbeatMs: number;
  /** Restarts allowed within `restartWindowMs` before the host is left `failed`. */
  maxRestarts: number;
  restartWindowMs: number;
  /** The clock of the restart window: the system's, unless a test moves its own. */
  now?: () => number;
  /** The kernel's thread standby, not used by workspace or user hosts. */
  standby?: HostStandby;
  /** The kernel's telemetry, handed to the host before each `init`; none in tests of a host alone. */
  telemetry?: TelemetryHub;
}

/** Where a host is in its life. */
export type HostState = "stopped" | "starting" | "running" | "failed";

/** Why a host was restarted or left failed. */
export interface HostExit {
  reason: "deadline" | "error" | "exit";
  message: string;
}

/** What the owner of a host hears about it. */
export interface HostHooks {
  /** Wires the endpoint's handlers before `init` is sent (the host's calls to the kernel, its notices). */
  attach(endpoint: Endpoint): void;
  /** The host started (again): `init` answered with `value`. */
  started?(value: unknown, restarts: number): void;
  /** The host went away and is being restarted (`willRestart`) or left failed. */
  exited?(exit: HostExit, willRestart: boolean): void;
}

/** Error code of the calls that were in flight when their host was restarted. */
export const HOST_RESTARTED = "host_restarted";

/** A host the kernel owns. */
export class Host {
  private worker: Worker | undefined;
  private endpoint: Endpoint | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private restarts: number[] = [];
  /** Why the host last went away. */
  private exit: HostExit | undefined;
  private generation = 0;
  private current: HostState = "stopped";
  private starting: Promise<void> | undefined;
  /** The previous worker's drain (`stop`): a new one starts once it is gone, never beside it. */
  private drained: Promise<void> = Promise.resolve();
  /** Stops handing the host the telemetry configuration. */
  private leave: (() => void) | undefined;

  constructor(
    readonly spec: HostSpec,
    private readonly hooks: HostHooks,
  ) {}

  get state(): HostState {
    return this.current;
  }

  /**
   * Starts the host and waits for its `init` to answer; a second call while starting waits for the same start. The
   * worker a `stop` let drain goes first: both would otherwise work on the same state (a thread's session file). A
   * start a `stop` cancelled (while it waited for that drain or spawned) fails with `host_restarted`: what waited for
   * it must not go on as if the host ran.
   */
  start(): Promise<void> {
    if (this.current === "running") return Promise.resolve();
    if (this.starting) return this.starting;
    if (this.current === "failed" && !this.room()) {
      const why = `${this.spec.name} keeps failing and is not started again yet: ${this.exit?.message}`;
      return Promise.reject(new RpcFailure(HOST_RESTARTED, why));
    }
    // A start of a failed host is one of the restarts its window allows, whoever asks for it (DMN-1719).
    return this.schedule({ counted: this.current === "failed" });
  }

  /**
   * Lets a host left failed start once more when it is next used, whatever its window says and without
   * spending a restart: its owner asks for it, as the user who reloads the init files they fixed (DMN-1719). Should it fail again, it is left failed again.
   */
  retry(): void {
    if (this.current === "failed") this.current = "stopped";
  }

  /**
   * Reserve one start synchronously; one that is `counted` spends a restart once it launches. A stop before launch
   * cancels the reservation for every waiter.
   */
  private schedule({ counted, cause }: { counted: boolean; cause?: Link }): Promise<void> {
    this.current = "starting";
    const generation = this.generation;
    const start = this.drained.then(() => {
      if (generation !== this.generation) throw this.cancelled();
      if (counted) this.restarts.push(this.now());
      return this.spawn(cause);
    });
    const tracked = start.finally(() => {
      if (this.starting === tracked) this.starting = undefined;
    });
    this.starting = tracked;
    return tracked;
  }

  /** The failure of a start a `stop` (or a newer start) took over. */
  private cancelled(): RpcFailure {
    return new RpcFailure(HOST_RESTARTED, `${this.spec.name} was stopped while starting`);
  }

  /**
   * Calls `method` on the host with the spec's deadline, or `deadlineMs`. A call past its deadline fails with
   * `deadline` once a ping told whether the host is stuck: if the ping misses too, the host restarts first, so the
   * caller's next call reaches the new host.
   */
  async call(method: string, params: unknown, deadlineMs = this.spec.deadlineMs): Promise<unknown> {
    if (this.current !== "running") await this.start();
    const endpoint = this.endpoint;
    if (!endpoint) throw new RpcFailure(HOST_RESTARTED, `${this.spec.name} is not running`);
    try {
      return await endpoint.call(method, params, deadlineMs);
    } catch (error) {
      if (error instanceof RpcFailure && error.code === DEADLINE && endpoint === this.endpoint) {
        const alive = await endpoint.call("ping", null, this.spec.deadlineMs).then(
          () => true,
          () => false,
        );
        if (!alive && endpoint === this.endpoint) this.fail({ reason: "deadline", message: error.message });
      }
      throw error;
    }
  }

  /** Sends a one-way notice to the host when it runs. */
  notify(name: string, payload: unknown): void {
    this.endpoint?.notify(name, payload);
  }

  /**
   * Terminates the host for good; a later `start` spawns a new one. A running host first gets to drain (`onDrain`:
   * a thread host ends its shell commands, whose processes outlive its worker; then, with telemetry on, it exports
   * what it holds), within the spec's deadline; nothing it sends meanwhile reaches the kernel. Resolves once the worker
   * is gone; the kernel's telemetry waits for that too before the daemon stops (`TelemetryHub.flushHosts`).
   */
  stop(): Promise<void> {
    if (this.worker !== undefined) {
      tracer()
        .startSpan("host.stop", { attributes: hostAttributes(this.spec.name) })
        .end();
    }
    this.generation++;
    this.starting = undefined;
    const draining = this.current === "running" ? this.endpoint : undefined;
    const worker = this.worker;
    if (draining !== undefined) {
      // Before `teardown` closes it: a closed endpoint sends nothing, but still hears `DRAINED`.
      draining.notify(DRAIN, null);
      this.worker = undefined;
    }
    this.teardown({ code: HOST_RESTARTED, message: `${this.spec.name} stopped` });
    this.current = "stopped";
    if (draining === undefined || worker === undefined) return Promise.resolve();
    const { promise: drained, resolve } = Promise.withResolvers<void>();
    draining.onNotice(DRAINED, () => resolve());
    // A host that does not drain in time is terminated all the same.
    const gone = deadline(drained, this.spec.drainMs ?? this.spec.deadlineMs, `${this.spec.name} did not drain`)
      .catch(() => {})
      .finally(() => worker.terminate());
    this.drained = gone;
    this.spec.telemetry?.flushing(gone);
    return gone;
  }

  /** Spawns the worker in a `host.start` span: a child of the active span, or for a restart a root linked to `cause`. */
  private spawn(cause?: Link): Promise<void> {
    const parent = cause === undefined ? context.active() : ROOT_CONTEXT;
    const span = tracer().startSpan(
      "host.start",
      {
        attributes: { ...hostAttributes(this.spec.name), "omfp.host.restart": cause !== undefined },
        ...(cause === undefined ? {} : { links: [cause] }),
      },
      parent,
    );
    return context.with(trace.setSpan(parent, span), () => this.launch(span));
  }

  private async launch(span: Span): Promise<void> {
    const generation = ++this.generation;
    this.current = "starting";
    const env = kernelEnv();
    const warmed = this.spec.standby?.take(env);
    const worker = warmed ?? new Worker(this.spec.entry, { env });
    const endpoint = new Endpoint(worker);
    this.worker = worker;
    this.endpoint = endpoint;
    // A stopped worker drains: only its `DRAINED` reaches the endpoint, whose handlers belong to a host that is gone.
    worker.addEventListener("message", (event) => {
      const frame: unknown = event.data;
      const drained = isObject(frame) && frame.rpc === "notice" && frame.name === DRAINED;
      if (worker !== this.worker && !drained) return;
      try {
        // Only frames cross this port: workers a host starts itself post to the host, not to the kernel.
        if (!endpoint.receive(frame)) throw new RpcFailure("bad_request", "it is no frame of the host protocol");
      } catch (error) {
        // What a host sends is the host's own: a message the kernel cannot take ends that host, never the kernel.
        if (generation !== this.generation) return;
        this.fail({ reason: "error", message: `its message was refused: ${failureOf(error).message}` });
      }
    });
    worker.addEventListener("error", (event) => {
      event.preventDefault();
      if (generation === this.generation) this.fail({ reason: "error", message: event.message });
    });
    worker.addEventListener("close", () => {
      if (generation === this.generation) this.fail({ reason: "exit", message: `${this.spec.name} exited` });
    });
    // The worker announces itself once its module listens: a module that awaits at its top level would miss an `init`
    // sent at once.
    const ready = warmed === undefined ? Promise.withResolvers<void>() : undefined;
    if (ready !== undefined) endpoint.onNotice(HOST_READY, () => ready.resolve());
    this.hooks.attach(endpoint);
    let value: unknown;
    try {
      if (ready !== undefined) {
        await deadline(
          ready.promise,
          this.spec.deadlineMs,
          `${this.spec.name} did not start within ${this.spec.deadlineMs} ms`,
        );
      }
      if (generation !== this.generation) throw this.cancelled();
      this.leave = this.spec.telemetry?.join(endpoint, this.spec.name);
      const init = typeof this.spec.init === "function" ? await this.spec.init() : this.spec.init;
      if (generation !== this.generation) throw this.cancelled();
      value = await endpoint.call("init", init, this.spec.deadlineMs);
    } catch (error) {
      endSpan(span, failureOf(error));
      if (generation === this.generation) {
        this.fail({ reason: "error", message: error instanceof Error ? error.message : String(error) });
      }
      // Only `init` was sent: a call waiting for this start was not, so its effect is known (PRT-639).
      throw error instanceof RpcFailure ? new RpcFailure(error.code, error.message) : error;
    }
    if (generation !== this.generation) {
      const cancelled = this.cancelled();
      endSpan(span, failureOf(cancelled));
      throw cancelled;
    }
    this.current = "running";
    hostRunning(this.spec.name, 1);
    this.heartbeat = setInterval(() => this.ping(generation, endpoint), this.spec.heartbeatMs);
    this.hooks.started?.(value, this.restarts.length);
    span.end();
  }

  private ping(generation: number, endpoint: Endpoint): void {
    endpoint.call("ping", null, this.spec.deadlineMs).catch((error: unknown) => {
      if (generation !== this.generation) return;
      const message = error instanceof Error ? error.message : String(error);
      this.fail({ reason: "deadline", message: `heartbeat: ${message}` });
    });
  }

  private fail(exit: HostExit): void {
    this.generation++;
    this.teardown({ code: HOST_RESTARTED, message: `${this.spec.name}: ${exit.message}` });
    this.exit = exit;
    const willRestart = this.room();
    this.current = "failed";
    this.starting = undefined;
    const span = tracer().startSpan(
      "host.exit",
      {
        attributes: {
          ...hostAttributes(this.spec.name),
          "omfp.host.exit_reason": exit.reason,
          "omfp.host.will_restart": willRestart,
        },
      },
      ROOT_CONTEXT,
    );
    countError("host", exit.reason);
    endSpan(span, { code: exit.reason, message: exit.message });
    // Reserve before notifying the owner. Its hook may call or stop this very host.
    // Waiters see the restart's outcome. Without a waiter, its own exit hook handles a failure.
    if (willRestart) this.schedule({ counted: true, cause: { context: span.spanContext() } }).catch(() => {});
    // What the owner logs of the failure belongs to its span.
    context.with(trace.setSpan(ROOT_CONTEXT, span), () => this.hooks.exited?.(exit, willRestart));
  }

  private now(): number {
    return (this.spec.now ?? Date.now)();
  }

  /** Whether the restarts within the window leave room for one more. */
  private room(): boolean {
    const now = this.now();
    this.restarts = this.restarts.filter((at) => now - at < this.spec.restartWindowMs);
    return this.restarts.length < this.spec.maxRestarts;
  }

  private teardown(error: { code: string; message: string }): void {
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.leave?.();
    this.leave = undefined;
    if (this.current === "running") hostRunning(this.spec.name, -1);
    this.endpoint?.close(error);
    this.endpoint = undefined;
    this.worker?.terminate();
    this.worker = undefined;
  }
}

/** The kind of the host named `name`: `thread`, `workspace` or `user`. */
function hostKind(name: string): string {
  const slash = name.indexOf("/");
  return slash < 0 ? name : name.slice(0, slash);
}

function hostAttributes(name: string) {
  return { "omfp.host": name, "omfp.host.kind": hostKind(name) };
}

/** Counts a host of `name`'s kind as running (`1`) or no more (`-1`) for `omfp.hosts.active`. */
function hostRunning(name: string, delta: 1 | -1): void {
  const kind = hostKind(name);
  activeHosts.set(kind, (activeHosts.get(kind) ?? 0) + delta);
}

/**
 * The host side: answers `ping`, runs `setup` on `init` with the kernel's init data, and returns the endpoint so the
 * host can register its handlers. Call it once at the top of a worker module.
 */
export function serveHost<Init>(setup: (endpoint: Endpoint, init: Init) => unknown): Endpoint {
  const scope = globalThis as unknown as {
    postMessage(message: unknown): void;
    addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  };
  const endpoint = new Endpoint(scope);
  endpoint.handle("ping", () => null);
  onDrain(endpoint, () => {});
  endpoint.handle("init", (init) => setup(endpoint, init as Init));
  serveTelemetry(endpoint);
  scope.addEventListener("message", (event) => endpoint.receive(event.data));
  endpoint.notify(HOST_READY, null);
  return endpoint;
}

/** The notice a host sends once it listens for the kernel's messages. */
export const HOST_READY = "host.ready";
/** The kernel's notice to a host it stops, and the host's answer once it drained. */
const DRAIN = "host.drain";
const DRAINED = "host.drained";

/**
 * Makes `drain` what the host does when the kernel stops it, before its worker is terminated; the host then exports
 * what its telemetry holds (nothing without telemetry), so the end of its traces goes with it. The kernel answers
 * nothing a draining host asks, so its calls, waiting or later, fail at once: a tool waiting for one (or a `job_wait`
 * that asks again once woken) ends instead of holding the drain until its deadline.
 */
export function onDrain(endpoint: Endpoint, drain: () => unknown): void {
  endpoint.onNotice(DRAIN, () => {
    endpoint.refuseCalls({ code: CLOSED, message: "the host is stopping" });
    void Promise.resolve()
      .then(drain)
      .catch((error: unknown) => console.warn(`draining failed: ${String(error)}`))
      .then(flushTelemetry)
      .finally(() => endpoint.notify(DRAINED, null));
  });
}

/** `promise`, or a `DEADLINE` failure after `ms`. */
async function deadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RpcFailure(DEADLINE, message)), ms);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}
