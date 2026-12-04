/**
 * Compacting a thread's context on demand (UI-910, UI-1245): `:compact`'s and `/compact`'s words are the focus of
 * pi's summary (`thread.compact`, pi's `AgentSession.compact`).
 */

import { isObject } from "../sdk/json.ts";

/** pi's refusals of a compaction with nothing to do. */
const SKIPPED = /^(Nothing to compact\b|Already compacted\b)/;

/** Whether pi's `reason` for not compacting means there was nothing to do: a skip, not a failure (UI-1245). */
export function isSkippedCompaction(reason: string): boolean {
  return SKIPPED.test(reason);
}

/** The size `thread.compact` reports (pi's `CompactionResult.tokensBefore`), when it is a positive number. */
export function tokensBefore(result: unknown): number | undefined {
  const before = isObject(result) ? result.tokensBefore : undefined;
  return typeof before === "number" && before > 0 ? before : undefined;
}
