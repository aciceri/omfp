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
  epoch: string;
  seq: number;
  event: E;
}

/** Receives the serialized `event` frame of every new event. */
export type FrameListener = (frame: string) => void;

/** What a topic gives a subscriber: an `EventLog` is one. */
export interface TopicSource {
  subscribe(since: Position | undefined, listener: FrameListener): Subscription;
}

/** How a subscription starts: the `subscribe` result, and the replayed frames that follow it. */
export interface Subscription {
  result: SubscribeResult;
  replay: string[];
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

  /** The events kept for replay, oldest first. */
  get tail(): readonly Sequenced<E>[] {
    return this.#tail;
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
    const sequenced = { epoch: this.#epoch, seq: this.#lastSeq, event };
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
    this.#listeners.add(listener);
    const close = () => {
      this.#listeners.delete(listener);
    };
    const replay = since === undefined ? undefined : this.#replay(since);
    if (replay === undefined) {
      return {
        result: { mode: "snapshot", epoch: this.#epoch, seq: this.#lastSeq, state: this.#state },
        replay: [],
        close,
      };
    }
    return {
      result: { mode: "replay", epoch: this.#epoch, fromSeq: (since?.seq ?? 0) + 1 },
      replay: replay.map((sequenced) => this.#frame(sequenced)),
      close,
    };
  }

  /** The events after `since`, or `undefined` when they cannot all be replayed. */
  #replay(since: Position): Sequenced<E>[] | undefined {
    if (since.epoch !== this.#epoch || since.seq > this.#lastSeq) return undefined;
    const oldestKept = this.#tail[0]?.seq ?? this.#lastSeq + 1;
    if (since.seq + 1 < oldestKept) return undefined;
    return this.#tail.filter((sequenced) => sequenced.seq > since.seq);
  }

  #frame(sequenced: Sequenced<E>): string {
    // The `event` frame of `EventFrame` (envelope.ts); a feature's own events are JSON of its topic.
    const frame = { type: "event", topic: this.topic, ...sequenced };
    return JSON.stringify(frame);
  }
}
