/**
 * The time the scheduler and the service backoff follow (DMN-323, DMN-326); tests pass a {@link ManualClock} they move
 * by hand (TST-003).
 */

/** Unix milliseconds and timers on them. */
export interface Clock {
  now(): number;
  /**
   * Calls `fire` once `now()` reached `atMs`, never before `at` returned (a time already past fires on a later turn),
   * so the caller always holds the cancel function before its callback runs; returns the function that cancels it.
   */
  at(atMs: number, fire: () => void): () => void;
}

/** Longest single wait of the system clock: it looks at the time again at least every minute. */
const RECHECK_MS = 60_000;

/**
 * The host's wall clock. A timer wakes at least every minute to look at the time again: a host that slept meanwhile
 * reaches a due time late (missed, DMN-325) rather than hours later.
 */
export const systemClock: Clock = {
  now: () => Date.now(),
  at(atMs, fire) {
    let timer: Timer | undefined;
    const check = () => {
      const left = atMs - Date.now();
      if (left <= 0) {
        timer = undefined;
        fire();
        return;
      }
      timer = setTimeout(check, Math.min(left, RECHECK_MS));
    };
    // Even a time already past waits for a later turn: the caller stores the cancel function first.
    timer = setTimeout(check, Math.max(0, Math.min(atMs - Date.now(), RECHECK_MS)));
    return () => {
      clearTimeout(timer);
      timer = undefined;
    };
  },
};

/** A clock that moves only when told: `advance` fires the timers it reaches, in time order. */
export class ManualClock implements Clock {
  #now: number;
  #timers: { atMs: number; seq: number; fire: () => void }[] = [];
  #seq = 0;

  constructor(startMs: number) {
    this.#now = startMs;
  }

  now(): number {
    return this.#now;
  }

  at(atMs: number, fire: () => void): () => void {
    const timer = { atMs, seq: this.#seq++, fire };
    this.#timers.push(timer);
    return () => {
      this.#timers = this.#timers.filter((kept) => kept !== timer);
    };
  }

  /** Moves to `toMs` (never back), firing every timer due by then, earliest first; a timer set meanwhile fires too. */
  set(toMs: number): void {
    for (;;) {
      const due = this.#timers
        .filter((timer) => timer.atMs <= toMs)
        .sort((a, b) => a.atMs - b.atMs || a.seq - b.seq)[0];
      if (due === undefined) break;
      this.#timers = this.#timers.filter((timer) => timer !== due);
      this.#now = Math.max(this.#now, due.atMs);
      due.fire();
    }
    this.#now = Math.max(this.#now, toMs);
  }

  advance(ms: number): void {
    this.set(this.#now + ms);
  }

  /** Jumps to `toMs` at once, as a host waking from sleep: the timers due by then fire late. */
  jump(toMs: number): void {
    this.#now = Math.max(this.#now, toMs);
    this.set(toMs);
  }
}
