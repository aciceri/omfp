/**
 * What the flavor's file readers (`readers/`) share: the deadline of one read, the size check of a file before it is
 * read, the text of bytes that may be binary, and the `3`, `2-5`, `1,4-6` selectors of pages and cells.
 */

import { stat } from "node:fs/promises";

/** The deadline of one read: `signal` aborts with the agent's call, or after `timeoutMs` with an error saying so. */
export interface Deadline extends Disposable {
  signal: AbortSignal;
}

/** A deadline for reading `what` (`using read = deadline(…)`: its timer goes with the read). */
export function deadline(signal: AbortSignal, timeoutMs: number, what: string): Deadline {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(new Error(`reading ${what} took more than ${timeoutMs} ms`)), timeoutMs);
  return { signal: AbortSignal.any([signal, late.signal]), [Symbol.dispose]: () => clearTimeout(timer) };
}

/** Rejects with `signal`'s reason once it aborts; for racing work that does not take a signal. */
export function aborted(signal: AbortSignal): Promise<never> {
  if (signal.aborted) return Promise.reject(reasonOf(signal));
  const { promise, reject } = Promise.withResolvers<never>();
  signal.addEventListener("abort", () => reject(reasonOf(signal)), { once: true });
  return promise;
}

/** Why `signal` aborted, as an error. */
export function reasonOf(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("the read was cancelled");
}

/** The size of the file at `path`; throws when it is over `maxBytes`, naming the option and `raw: true`. */
export async function checkSize(path: string, maxBytes: number, option: string): Promise<number> {
  const { size } = await stat(path);
  if (size > maxBytes) {
    throw new Error(
      `${path} is ${formatSize(size)}, over this reader's ${formatSize(maxBytes)} (${option}); read it with raw: true`,
    );
  }
  return size;
}

/** `bytes` as `1.5 KB`, `12 MB`. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** Strict UTF-8, failing on invalid bytes. */
const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** `bytes` as text when they are UTF-8 without NUL; `undefined` for binary content. */
export function textOf(bytes: Uint8Array): string | undefined {
  if (bytes.subarray(0, 8192).includes(0)) return undefined;
  try {
    return UTF8.decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * The numbers `selector` names among 1..`count`, in order without repeats: `3`, `2-5`, `4-` (to the end), joined by
 * commas. Throws naming the form for anything else and for numbers out of range.
 */
export function numbersOf(selector: string, count: number, what: string): number[] {
  const numbers = new Set<number>();
  for (const part of selector.split(",")) {
    const match = /^\s*(\d+)\s*(?:(-)\s*(\d+)?\s*)?$/.exec(part);
    if (match === null) {
      throw new Error(`${JSON.stringify(selector)} is no ${what} selector: use 3, 2-5, 4- or 1,4-6`);
    }
    const first = Number(match[1]);
    const last = match[2] === undefined ? first : match[3] === undefined ? count : Number(match[3]);
    if (first < 1 || first > count || last < first || last > count) {
      throw new Error(`${what}s ${part.trim()} are not within 1-${count}`);
    }
    for (let number = first; number <= last; number++) numbers.add(number);
  }
  return [...numbers];
}

/** `numbers` as a selector `numbersOf` reads back in the same order: runs of consecutive numbers as `a-b`. */
export function selectorOf(numbers: readonly number[]): string {
  const parts: string[] = [];
  let start = numbers[0];
  let end = start;
  for (const number of [...numbers.slice(1), undefined]) {
    if (number !== undefined && end !== undefined && number === end + 1) {
      end = number;
      continue;
    }
    if (start !== undefined) parts.push(start === end ? String(start) : `${start}-${end}`);
    start = number;
    end = number;
  }
  return parts.join(",");
}
