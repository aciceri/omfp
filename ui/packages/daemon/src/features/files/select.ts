/**
 * Bounded work for the files methods (D-24: the kernel does only bounded work per call): the best `limit` items of a
 * listing kept while it streams by (never the whole listing sorted), and async checks run a few at a time.
 */

/** Keeps the `limit` smallest items by `compare` offered to it, in order; memory and work bounded by `limit`. */
export class TopN<T> {
  readonly #items: T[] = [];
  /** How many items were offered. */
  offered = 0;

  constructor(
    private readonly limit: number,
    private readonly compare: (a: T, b: T) => number,
  ) {}

  offer(item: T): void {
    this.offered++;
    const items = this.#items;
    const last = items.at(-1);
    if (items.length === this.limit && last !== undefined && this.compare(item, last) >= 0) return;
    // Binary search of the first item greater than `item`: equal items keep their arrival order.
    let low = 0;
    let high = items.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.compare(items[middle] as T, item) <= 0) low = middle + 1;
      else high = middle;
    }
    items.splice(low, 0, item);
    if (items.length > this.limit) items.pop();
  }

  /** The kept items, smallest first. */
  get items(): readonly T[] {
    return this.#items;
  }
}

/** How many filesystem checks run at once. */
export const CHECK_CONCURRENCY = 16;

/** `check(item)` for every item, at most {@link CHECK_CONCURRENCY} at a time; the results in the items' order. */
export async function checkAll<T, R>(items: readonly T[], check: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (let at = next++; at < items.length; at = next++) results[at] = await check(items[at] as T);
  };
  await Promise.all(Array.from({ length: Math.min(CHECK_CONCURRENCY, items.length) }, worker));
  return results;
}
