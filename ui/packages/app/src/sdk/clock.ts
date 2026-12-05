/**
 * The window's wall clock and ticker. Tests provide a manually advanced clock. Elapsed job durations still use
 * the monotonic clock (UI-681); absolute job estimates use this wall clock (UI-1258).
 */

import { createContext, useContext, useEffect, useState } from "react";

export interface Clock {
  now(): number;
  /** Calls `tick` every `ms` milliseconds until the returned function is called. */
  every(ms: number, tick: () => void): () => void;
}

const systemClock: Clock = {
  now: () => Date.now(),
  every: (ms, tick) => {
    const id = setInterval(tick, ms);
    return () => clearInterval(id);
  },
};

export const ClockContext = createContext<Clock>(systemClock);

export function useClock(): Clock {
  return useContext(ClockContext);
}

/** Read the wall clock once per render and tick every second until `until` (Infinity for elapsed time). */
export function useTickingClock(until: number | undefined): number {
  const clock = useClock();
  const [, setTicks] = useState(0);
  const now = clock.now();
  const ticking = until !== undefined && now < until;
  useEffect(() => (ticking ? clock.every(1000, () => setTicks((ticks) => ticks + 1)) : undefined), [clock, ticking]);
  return now;
}
