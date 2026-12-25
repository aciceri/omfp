/**
 * The event log of one protocol topic (port of the Rust daemon's `event_log.rs`): numbers events with a gapless,
 * strictly increasing `seq` within an `epoch`, folds them into the topic's state with its reducer, keeps a bounded tail
 * for replay, and fans every event out to its subscribers as one serialized `event` frame. A subscription from a
 * position still in the tail replays the missed events; any other starts from a snapshot of the state.
 *
 * Everything runs on the kernel's thread, so a subscription registered synchronously right after its snapshot or
 * replay is computed misses no event and sees none twice.
 */

import type { Position, SubscribeResult } from "@omfp/protocol";

/** An event with its position. */
export interface Sequenced<E> {
  readonly epoch: string;
  readonly seq: number;
  readonly event: E;
}

/** Receives the serialized `event` frame of every new event. */
export type FrameListener = (frame: string) => void;

/** What a topic gives a subscriber: an `EventLog` is one. */
export interface TopicSource {
  subscribe(since: Position | undefined, listener: FrameListener): Subscription;
}

/** How a subscription starts: the `subscribe` result, and the replayed frames that follow it. */
export interface Subscription {
  readonly result: SubscribeResult;
  readonly replay: readonly string[];
  /** Stops delivery to the listener. */
  close(): void;
}

/** The log of one topic. */
export class EventLog<E, S> implements TopicSource {
  #epoch: string;
  #lastSeq = 0;
  #state: S;
  /** The newest events, oldest first, at most `capacity`. */
  #tail: Sequenced<E>[] = [];
  readonly #listeners = new Set<FrameListener>();

  constructor(
    readonly topic: string,
    epoch: string,
    state: S,
    private readonly apply: (state: S, event: E) => S,
    private readonly capacity: number,
  ) {
    this.#epoch = epoch;
    this.#state = state;
  }

  /** The state after every event so far. */
  get state(): S {
    return this.#state;
  }

  /** Snapshot of the retained positions, oldest first. As with state, event values belong to the reducer. */
  get tail(): readonly Sequenced<E>[] {
    return Object.freeze(this.#tail.slice());
  }

  /** Visit just the retained events. The copy stays private and stable across a push made by the visitor. */
  visitRetained(visit: (event: E) => void): void {
    for (const { event } of this.#tail.slice()) visit(event);
  }

  /** How many subscriptions follow the topic now. */
  get followers(): number {
    return this.#listeners.size;
  }

  /**
   * Starts a new epoch (a host started again): numbering restarts and earlier positions can no longer be replayed, so
   * a client resuming from one gets a snapshot. The state carries over.
   */
  newEpoch(epoch: string): void {
    this.#epoch = epoch;
    this.#lastSeq = 0;
    this.#tail = [];
  }

  /** Applies `event`, numbers it, keeps it for replay and sends it to every subscriber; returns its `seq`. */
  push(event: E): number {
    this.#state = this.apply(this.#state, event);
    this.#lastSeq += 1;
    const sequenced = Object.freeze({ epoch: this.#epoch, seq: this.#lastSeq, event });
    if (this.capacity > 0) {
      if (this.#tail.length === this.capacity) this.#tail.shift();
      this.#tail.push(sequenced);
    }
    if (this.#listeners.size > 0) {
      const frame = this.#frame(sequenced);
      for (const listener of this.#listeners) listener(frame);
    }
    return this.#lastSeq;
  }

  /**
   * Subscribes `listener` from `since`: a replay when every later event is still kept in this epoch, otherwise a
   * snapshot of the state (PRT-020). Live events reach the listener from now on.
   */
  subscribe(since: Position | undefined, listener: FrameListener): Subscription {
    const epoch = this.#epoch;
    const seq = this.#lastSeq;
    // The tail is gapless. A client just before its first event can still catch up in full.
    const beforeTail = seq - this.#tail.length;
    const canReplay = since?.epoch === epoch && since.seq >= beforeTail && since.seq <= seq;
    const replay = canReplay ? this.#tail.slice(since.seq - beforeTail).map((item) => this.#frame(item)) : [];
    this.#listeners.add(listener);
    return {
      result: canReplay
        ? { mode: "replay", epoch, fromSeq: since.seq + 1 }
        : { mode: "snapshot", epoch, seq, state: this.#state },
      replay: Object.freeze(replay),
      close: () => {
        this.#listeners.delete(listener);
      },
    };
  }

  #frame(sequenced: Sequenced<E>): string {
    // The `event` frame of `EventFrame` (envelope.ts); a feature's own events are JSON of its topic.
    const frame = { type: "event", topic: this.topic, ...sequenced };
    return JSON.stringify(frame);
  }
}
