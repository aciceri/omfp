/**
 * The daemon's opt-in thread worker standby (DMN-1447, DMN-1448): keeps one unbound worker that has loaded its
 * module and listened for init. There is no session, per-thread state, telemetry or restart budget until a Host
 * takes it. A missing, still loading or stale spare never delays a normal start.
 */

import { isObject } from "@omfp/core";
import { HOST_READY, kernelEnv } from "./supervisor.ts";

interface StandbySlot {
  worker: Worker;
  env: Record<string, string>;
  ready: boolean;
  settled: Promise<boolean>;
  /** Removes the unbound worker's handlers; `false` also terminates it. */
  release(keep: boolean): void;
}

/** One best-effort, unbound worker. Failures are not host exits and are retried on demand, not in a loop. */
export class HostStandby {
  #enabled = false;
  #slot: StandbySlot | undefined;

  constructor(
    private readonly entry: URL | string,
    private readonly deadlineMs: number,
  ) {}

  /** Applies a setting immediately; the promise describes whether the resulting slot reached readiness. */
  setEnabled(enabled: boolean): Promise<boolean> {
    this.#enabled = enabled;
    if (enabled) return this.#fill();
    this.#slot?.release(false);
    return Promise.resolve(false);
  }

  /** Takes a ready worker once. Never waits for a load or uses an older kernel environment (DMN-1274). */
  take(env: Record<string, string>): Worker | undefined {
    if (!this.#enabled) return undefined;
    const slot = this.#slot;
    if (slot === undefined) {
      void this.#fill();
      return undefined;
    }
    const matches =
      Object.keys(env).length === Object.keys(slot.env).length &&
      Object.entries(slot.env).every(([key, value]) => env[key] === value);
    if (!matches) {
      slot.release(false);
      void this.#fill();
      return undefined;
    }
    // Leave a load already in flight alone; this caller gets its own worker.
    if (!slot.ready) return undefined;
    slot.release(true);
    void this.#fill();
    return slot.worker;
  }

  #fill(): Promise<boolean> {
    if (!this.#enabled) return Promise.resolve(false);
    if (this.#slot !== undefined) return this.#slot.settled;
    const env = kernelEnv();
    let worker: Worker;
    try {
      worker = new Worker(this.entry, { env });
    } catch {
      return Promise.resolve(false);
    }
    const { promise: settled, resolve } = Promise.withResolvers<boolean>();
    const fail = () => slot.release(false);
    const onError = (event: ErrorEvent) => {
      event.preventDefault();
      fail();
    };
    const onMessage = (event: MessageEvent<unknown>) => {
      const frame = event.data;
      if (!isObject(frame) || frame.rpc !== "notice" || frame.name !== HOST_READY) return;
      clearTimeout(timer);
      worker.removeEventListener("message", onMessage);
      slot.ready = true;
      resolve(true);
    };
    const timer = setTimeout(fail, this.deadlineMs);
    const slot: StandbySlot = {
      worker,
      env,
      ready: false,
      settled,
      release: (keep) => {
        this.#slot = undefined;
        clearTimeout(timer);
        worker.removeEventListener("message", onMessage);
        worker.removeEventListener("error", onError);
        worker.removeEventListener("close", fail);
        if (!keep) worker.terminate();
        resolve(keep);
      },
    };
    this.#slot = slot;
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    worker.addEventListener("close", fail);
    return settled;
  }
}
