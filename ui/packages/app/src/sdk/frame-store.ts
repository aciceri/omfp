/**
 * Per-frame snapshots of the client model (UI-012): any number of model changes between two animation frames end in
 * one snapshot, and React renders from snapshots only, so streaming deltas cost at most one render per frame.
 */

import type { ConnectionStatus, Dirty, Index, ModelView, ThreadView, TopicState, WorkspaceJobs } from "@omfp/client";
import type { JobState, TerminalState, ViewsState } from "@omfp/protocol";

/** What the store reads from the client. */
export interface ModelSource {
  readonly model: ModelView;
  /** Like `Client.changes()`: `next()` resolves once the model changed since the previous call. */
  changes(): { next(): Promise<void> };
  takeDirty(): Dirty;
}

/** The model as of one frame. Every field is an immutable reference taken from the model, so selectors can compare
 * by identity across frames. */
export interface Snapshot {
  /** Increases by one per committed frame. */
  readonly frame: number;
  /** The model's revision at this frame. */
  readonly revision: number;
  /** What changed since the previous frame. */
  readonly dirty: Dirty;
  readonly connection: ConnectionStatus;
  /** The methods the daemon offers (`HelloResult.methods` of the latest hello); `undefined` before the first. */
  readonly methods: ReadonlySet<string> | undefined;
  readonly index: Index;
  readonly threads: ReadonlyMap<string, ThreadView>;
  /** Views state of followed workspaces (PRT-040), by workspace id. */
  readonly views: ReadonlyMap<string, ViewsState>;
  /** Followed jobs (PRT-041), by job id. */
  readonly jobs: ReadonlyMap<string, JobState>;
  /** Followed PTY sessions (TRM-100), by terminal id. */
  readonly terminals: ReadonlyMap<string, TerminalState>;
  /** Followed declared jobs (PRT-200) and the run events applied live, by workspace id. */
  readonly workspaceJobs: ReadonlyMap<string, WorkspaceJobs>;
  readonly topics: readonly TopicState[];
}

/** A pending wake belongs to one run of the store. A manual scheduler can ignore the optional cancellation. */
export type FrameScheduler = (commit: () => void, signal?: AbortSignal) => void;
type ScheduleWake = (wake: () => void) => () => void;

/** Some renderers suspend paint while hidden. Move just the pending wake between clocks (UI-1794). */
export function visibilityFrames(
  page: EventTarget & { readonly hidden: boolean },
  paint: ScheduleWake,
  delay: ScheduleWake,
): FrameScheduler {
  return (commit, signal) => {
    if (signal?.aborted) return;
    let cancel: (() => void) | undefined;
    function stop(): void {
      page.removeEventListener("visibilitychange", arm);
      signal?.removeEventListener("abort", stop);
      cancel?.();
      cancel = undefined;
    }
    function arm(): void {
      cancel?.();
      const wake = () => {
        if (cancel !== release) return;
        stop();
        commit();
      };
      const release = (page.hidden ? delay : paint)(wake);
      cancel = release;
    }
    page.addEventListener("visibilitychange", arm);
    signal?.addEventListener("abort", stop);
    arm();
  };
}

const paint: ScheduleWake = (wake) => {
  const id = requestAnimationFrame(wake);
  return () => cancelAnimationFrame(id);
};
const hiddenTick: ScheduleWake = (wake) => {
  const id = setTimeout(wake, 250);
  return () => clearTimeout(id);
};
export const animationFrame: FrameScheduler = (commit, signal) =>
  visibilityFrames(document, paint, hiddenTick)(commit, signal);

function capture(model: ModelView, dirty: Dirty, frame: number): Snapshot {
  return {
    frame,
    revision: model.revision,
    dirty,
    connection: model.connection,
    methods: model.methods,
    index: model.index,
    threads: model.threads,
    views: model.views,
    jobs: model.jobs,
    terminals: model.terminals,
    workspaceJobs: model.workspaceJobs,
    topics: model.topics,
  };
}

/** Holds the current {@link Snapshot} and wakes subscribers once per frame with changes (`useSyncExternalStore`). */
export class FrameStore {
  readonly #source: ModelSource;
  readonly #schedule: FrameScheduler;
  readonly #listeners = new Set<() => void>();
  #snapshot: Snapshot;
  readonly #changes: ReturnType<ModelSource["changes"]>;
  #running: AbortController | undefined;
  #waiting = false;

  constructor(source: ModelSource, schedule: FrameScheduler = animationFrame) {
    this.#source = source;
    this.#schedule = schedule;
    this.#changes = source.changes();
    this.#snapshot = capture(source.model, source.takeDirty(), 0);
  }

  /** The latest committed snapshot; stable between frames. */
  readonly getSnapshot = (): Snapshot => this.#snapshot;

  /** Calls `listener` after each committed frame; returns the unsubscribe function. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Follows the model until {@link FrameStore.stop}: after each change, waits for the next frame, then commits. */
  start(): void {
    if (this.#running) {
      return;
    }
    this.#running = new AbortController();
    this.#advance();
  }

  stop(): void {
    this.#running?.abort();
    this.#running = undefined;
  }

  /** Takes a snapshot of the model now and wakes subscribers when anything changed since the last one. */
  commit(): void {
    const { model } = this.#source;
    if (model.revision === this.#snapshot.revision) {
      this.#source.takeDirty();
      return;
    }
    this.#snapshot = capture(model, this.#source.takeDirty(), this.#snapshot.frame + 1);
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }

  /** One outstanding change subscription survives a stop/start. A queued commit does not. */
  #advance(): void {
    const run = this.#running;
    if (!run || this.#waiting) return;
    if (this.#source.model.revision === this.#snapshot.revision) {
      this.#waiting = true;
      void this.#changes.next().then(() => {
        this.#waiting = false;
        this.#advance();
      });
      return;
    }
    this.#schedule(() => {
      if (run.signal.aborted) return;
      this.commit();
      if (!run.signal.aborted) this.#advance();
    }, run.signal);
  }
}
